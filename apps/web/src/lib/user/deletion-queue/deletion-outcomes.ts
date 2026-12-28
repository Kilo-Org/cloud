import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import {
  kilocode_users,
  user_deletion_requests,
  user_deletion_steps,
  type UserDeletionRequest,
  type UserDeletionStep,
} from '@kilocode/db/schema';
import {
  UserDeletionAuditEventType,
  UserDeletionCloudSubjectResolution,
  UserDeletionRequestStatus,
  UserDeletionStepKey,
  UserDeletionStepStatus,
  type UserDeletionManualEvidence,
  type UserDeletionTaskProgress,
} from '@kilocode/db/schema-types';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { withWebAuthorityWriter } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { lockGitHubIdentityWrites } from '@kilocode/db/github-identity';
import { invalidateDeviceSession } from '@kilocode/web-shared/lib/auth/device-session-cache';
import { scheduleDeviceSessionRealtimeClose } from '@/lib/auth/device-session-realtime';
import { anonymizeCloudUserData } from '@/lib/user';
import { lockAccountErasure } from '@/lib/user/account-erasure-lock';
import {
  flushWebhookTriggerErasureForUser,
  WEBHOOK_TRIGGER_ERASURE_CLEANUP_BUDGET_MS,
} from '@/lib/user/webhook-trigger-erasure';
import {
  prepareOpenAiIdentityHasher,
  type PreparedOpenAiIdentityHasher,
} from '../blocked-openai-identities';
import { disableUserAccessForDeletion } from '@/lib/user/deletion-queue/deletion-access';
import { catalogEntryFor, teardownStepKeys } from '@/lib/user/deletion-queue/deletion-catalog';
import { deletionRequestAuditHmac } from '@/lib/user/deletion-queue/deletion-hmac';
import {
  USER_DELETION_ANONYMIZE_MIN_STATEMENT_TIMEOUT_MS,
  USER_DELETION_ANONYMIZE_TIMEOUT_BUFFER_MS,
  USER_DELETION_BULK_RETRY_MAX,
  USER_DELETION_CONTINUE_DELAY_MS,
  USER_DELETION_MAX_ORDINARY_ATTEMPTS,
  USER_DELETION_RATE_LIMIT_ATTENTION_MS,
  USER_DELETION_RATE_LIMIT_FALLBACK_MS,
  USER_DELETION_RETRY_BASE_MS,
  USER_DELETION_RETRY_CAP_MS,
} from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import {
  writeDeletionActivities,
  writeDeletionActivity,
  writeDeletionAudit,
  writeDeletionAudits,
} from '@/lib/user/deletion-queue/deletion-audit';
import { advanceDeletionGates } from '@/lib/user/deletion-queue/deletion-completion';
import type {
  DeletionHandlerOutcome,
  DeletionPreflightOutcome,
  PersistTaskOutcomeResult,
} from '@/lib/user/deletion-queue/deletion-types';
import {
  ACTIVE_REQUEST_STATUSES,
  ATTENTION_TASK_STATUSES,
  SUCCESSFUL_TASK_STATUSES,
} from '@/lib/user/deletion-queue/deletion-types';

function requestAuditHmac(request: UserDeletionRequest): Promise<string> {
  return deletionRequestAuditHmac({
    targetEmailHmac: request.target_email_hmac,
    pylonTicketRef: request.pylon_ticket_ref,
  });
}

export function ordinaryRetryDelayMs(
  windowAttemptAfterIncrement: number,
  random = Math.random
): number {
  const exponent = Math.max(0, windowAttemptAfterIncrement - 1);
  const delay = Math.min(USER_DELETION_RETRY_CAP_MS, USER_DELETION_RETRY_BASE_MS * 2 ** exponent);
  return Math.floor(delay / 2 + random() * (delay / 2));
}

export async function persistHandlerOutcome(params: {
  requestId: string;
  stepKey: UserDeletionStepKey;
  claimToken: string;
  outcome: DeletionHandlerOutcome;
  handlerDeadlineAt?: number;
}): Promise<PersistTaskOutcomeResult> {
  const result =
    params.outcome.kind === 'succeeded' && params.stepKey === UserDeletionStepKey.Anonymize
      ? await persistAnonymizeSuccessTx(params)
      : await persistHandlerOutcomeTx(params);
  const shouldAdvanceGates =
    (result.kind === 'applied' &&
      (result.effectiveOutcome.kind === 'succeeded' ||
        result.effectiveOutcome.kind === 'not_applicable')) ||
    (result.kind === 'already_terminal' &&
      (params.outcome.kind === 'succeeded' || params.outcome.kind === 'not_applicable'));
  if (shouldAdvanceGates) {
    await advanceDeletionGates(params.requestId);
  }
  return result;
}

async function persistHandlerOutcomeTx(params: {
  requestId: string;
  stepKey: UserDeletionStepKey;
  claimToken: string;
  outcome: DeletionHandlerOutcome;
}): Promise<PersistTaskOutcomeResult> {
  return db.transaction(async tx => {
    const locked = await lockClaimedStep(tx, params);
    if (locked.kind !== 'running') return locked;

    await persistTaskDispositionTx(tx, {
      request: locked.request,
      step: locked.step,
      stepKey: params.stepKey,
      outcome: params.outcome,
    });
    return { kind: 'applied', effectiveOutcome: params.outcome };
  });
}

async function persistAnonymizeSuccessTx(params: {
  requestId: string;
  stepKey: UserDeletionStepKey;
  claimToken: string;
  outcome: DeletionHandlerOutcome;
  handlerDeadlineAt?: number;
}): Promise<PersistTaskOutcomeResult> {
  const hashOpenAiIdentity = await prepareOpenAiIdentityHasher();
  const persist = async (
    tx: DrizzleTransaction,
    fenceWaitExpired = false
  ): Promise<PersistTaskOutcomeResult & { deletedDeviceSessionIds?: readonly string[] }> => {
    const locked = await lockClaimedStep(tx, params);
    if (locked.kind !== 'running') return locked;

    const remainingMs = (params.handlerDeadlineAt ?? Date.now()) - Date.now();
    const timeoutMs = remainingMs - USER_DELETION_ANONYMIZE_TIMEOUT_BUFFER_MS;
    if (fenceWaitExpired || timeoutMs < USER_DELETION_ANONYMIZE_MIN_STATEMENT_TIMEOUT_MS) {
      const outcome: DeletionHandlerOutcome = { kind: 'continue' };
      await persistTaskDispositionTx(tx, {
        request: locked.request,
        step: locked.step,
        stepKey: params.stepKey,
        outcome,
      });
      return { kind: 'applied', effectiveOutcome: outcome };
    }

    const steps = await tx
      .select()
      .from(user_deletion_steps)
      .where(eq(user_deletion_steps.request_id, params.requestId));
    for (const key of teardownStepKeys(locked.request.catalog_version)) {
      const teardown = steps.find(candidate => candidate.step_key === key);
      if (!teardown || !(SUCCESSFUL_TASK_STATUSES as readonly string[]).includes(teardown.status)) {
        const outcome: DeletionHandlerOutcome = {
          kind: 'needs_attention',
          errorCode: 'teardown_incomplete',
        };
        await persistTaskDispositionTx(tx, {
          request: locked.request,
          step: locked.step,
          stepKey: params.stepKey,
          outcome,
        });
        return { kind: 'applied', effectiveOutcome: outcome };
      }
    }

    const userId = locked.request.user_id;
    if (!userId) {
      const outcome: DeletionHandlerOutcome = {
        kind: 'needs_attention',
        errorCode: 'user_missing',
      };
      await persistTaskDispositionTx(tx, {
        request: locked.request,
        step: locked.step,
        stepKey: params.stepKey,
        outcome,
      });
      return { kind: 'applied', effectiveOutcome: outcome };
    }

    await tx.execute(sql.raw(`SET LOCAL statement_timeout = ${Math.floor(timeoutMs)}`));
    await lockAccountErasure(tx);
    // GitHub identity writers take this lock before the user row. Keep the same order.
    await lockGitHubIdentityWrites(tx, userId);
    const [user] = await tx
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, userId))
      .for('update')
      .limit(1);
    if (!user) {
      const outcome: DeletionHandlerOutcome = {
        kind: 'needs_attention',
        errorCode: 'user_missing',
      };
      await persistTaskDispositionTx(tx, {
        request: locked.request,
        step: locked.step,
        stepKey: params.stepKey,
        outcome,
      });
      return { kind: 'applied', effectiveOutcome: outcome };
    }

    const anonymized = await anonymizeCloudUserData(tx, userId, true, hashOpenAiIdentity);
    const deletedDeviceSessionIds = anonymized?.deletedDeviceSessionIds ?? [];
    await tx
      .update(user_deletion_requests)
      .set({
        anonymized_at: sql`coalesce(${user_deletion_requests.anonymized_at}, now())`,
      })
      .where(eq(user_deletion_requests.id, params.requestId));
    await writeDeletionAudit(tx, {
      requestId: params.requestId,
      eventType: UserDeletionAuditEventType.Anonymized,
      targetEmailHmac: await requestAuditHmac(locked.request),
      subjectKey: 'request',
    });
    await persistTaskDispositionTx(tx, {
      request: locked.request,
      step: locked.step,
      stepKey: params.stepKey,
      outcome: params.outcome,
    });
    return {
      kind: 'applied',
      effectiveOutcome: params.outcome,
      anonymizedUserId: userId,
      deletedDeviceSessionIds,
    };
  };
  const closeAfterCommit = async (
    result: PersistTaskOutcomeResult & { deletedDeviceSessionIds?: readonly string[] }
  ): Promise<PersistTaskOutcomeResult> => {
    const { deletedDeviceSessionIds, ...rest } = result;
    if (rest.kind === 'applied' && rest.anonymizedUserId) {
      const anonymizedUserId = rest.anonymizedUserId;
      for (const sessionId of deletedDeviceSessionIds ?? []) {
        invalidateDeviceSession(sessionId);
      }
      void scheduleDeviceSessionRealtimeClose({ kiloUserId: anonymizedUserId }, { persist: false });
      const baseDeadline =
        params.handlerDeadlineAt ?? Date.now() + WEBHOOK_TRIGGER_ERASURE_CLEANUP_BUDGET_MS;
      const deadlineMs = Math.min(
        Date.now() + WEBHOOK_TRIGGER_ERASURE_CLEANUP_BUDGET_MS,
        baseDeadline - USER_DELETION_ANONYMIZE_TIMEOUT_BUFFER_MS
      );
      if (deadlineMs > Date.now()) {
        try {
          await flushWebhookTriggerErasureForUser(anonymizedUserId, { deadlineMs });
        } catch (error) {
          console.warn('Webhook trigger erasure deferred', {
            errorName: error instanceof Error ? error.name : 'Unknown',
          });
        }
      }
    }
    return rest;
  };
  const abortWaitAfterMs =
    (params.handlerDeadlineAt ?? Date.now()) -
    Date.now() -
    USER_DELETION_ANONYMIZE_TIMEOUT_BUFFER_MS -
    USER_DELETION_ANONYMIZE_MIN_STATEMENT_TIMEOUT_MS;
  if (abortWaitAfterMs <= 0) {
    return await closeAfterCommit(await db.transaction(tx => persist(tx, true)));
  }

  const signal = AbortSignal.timeout(abortWaitAfterMs);
  try {
    return await closeAfterCommit(await withWebAuthorityWriter(persist, { signal }));
  } catch (error) {
    if (
      !signal.aborted ||
      (error !== signal.reason && !(error instanceof Error && error.cause === signal.reason))
    ) {
      throw error;
    }
    return await closeAfterCommit(await db.transaction(tx => persist(tx, true)));
  }
}

async function lockClaimedStep(
  tx: DrizzleTransaction,
  params: {
    requestId: string;
    stepKey: UserDeletionStepKey;
    claimToken: string;
    outcome: DeletionHandlerOutcome;
  }
): Promise<
  | { kind: 'running'; request: UserDeletionRequest; step: UserDeletionStep }
  | PersistTaskOutcomeResult
> {
  const [request] = await tx
    .select()
    .from(user_deletion_requests)
    .where(eq(user_deletion_requests.id, params.requestId))
    .for('update');
  if (!request) return { kind: 'stale_claim' };

  const [step] = await tx
    .select()
    .from(user_deletion_steps)
    .where(
      and(
        eq(user_deletion_steps.request_id, params.requestId),
        eq(user_deletion_steps.step_key, params.stepKey),
        eq(user_deletion_steps.claim_token, params.claimToken)
      )
    )
    .for('update');

  if (!step) {
    const [existing] = await tx
      .select()
      .from(user_deletion_steps)
      .where(
        and(
          eq(user_deletion_steps.request_id, params.requestId),
          eq(user_deletion_steps.step_key, params.stepKey)
        )
      )
      .for('update');
    if (
      existing &&
      (params.outcome.kind === 'succeeded' || params.outcome.kind === 'not_applicable') &&
      (existing.status === UserDeletionStepStatus.Succeeded ||
        existing.status === UserDeletionStepStatus.NotApplicable)
    ) {
      await tx
        .update(user_deletion_requests)
        .set({ last_progress_at: sql`now()` })
        .where(eq(user_deletion_requests.id, params.requestId));
      return { kind: 'already_terminal' };
    }
    return { kind: 'stale_claim' };
  }
  if (step.status !== UserDeletionStepStatus.Running) {
    return { kind: 'stale_claim' };
  }
  return { kind: 'running', request, step };
}

async function persistTaskDispositionTx(
  tx: DrizzleTransaction,
  params: {
    request: UserDeletionRequest;
    step: UserDeletionStep;
    stepKey: UserDeletionStepKey;
    outcome: DeletionHandlerOutcome;
  }
): Promise<void> {
  const now = sql`now()`;
  const { request, step, stepKey, outcome } = params;

  switch (outcome.kind) {
    case 'continue':
      await tx
        .update(user_deletion_steps)
        .set({
          status: UserDeletionStepStatus.Pending,
          available_at: sql`now() + interval '${sql.raw(String(USER_DELETION_CONTINUE_DELAY_MS / 1000))} seconds'`,
          claim_token: null,
          claimed_until: null,
          progress_json: outcome.progress ?? step.progress_json,
          last_error_code: null,
          rate_limited_since: null,
        })
        .where(eq(user_deletion_steps.id, step.id));
      await writeDeletionActivity(tx, {
        requestId: request.id,
        stepKey,
        eventType: 'continue',
        details: {
          processed_count: outcome.progress?.processed_count,
          scanned_count: outcome.progress?.scanned_count,
        },
      });
      break;
    case 'retry': {
      const nextWindow = step.window_attempt_count + 1;
      const nextLifetime = step.lifetime_attempt_count + 1;
      if (nextWindow >= USER_DELETION_MAX_ORDINARY_ATTEMPTS) {
        await moveToAttention(tx, {
          stepId: step.id,
          requestId: request.id,
          stepKey,
          hmac: await requestAuditHmac(request),
          errorCode: outcome.errorCode,
          windowAttempt: nextWindow,
          lifetimeAttempt: nextLifetime,
          progress: outcome.progress,
        });
        break;
      }
      const delayMs = ordinaryRetryDelayMs(nextWindow);
      await tx
        .update(user_deletion_steps)
        .set({
          status: UserDeletionStepStatus.RetryWait,
          available_at: sql`now() + interval '${sql.raw(String(Math.max(1, Math.ceil(delayMs / 1000))))} seconds'`,
          claim_token: null,
          claimed_until: null,
          window_attempt_count: nextWindow,
          lifetime_attempt_count: nextLifetime,
          last_error_code: outcome.errorCode,
          rate_limited_since: null,
          progress_json: outcome.progress ?? step.progress_json,
        })
        .where(eq(user_deletion_steps.id, step.id));
      await writeDeletionActivity(tx, {
        requestId: request.id,
        stepKey,
        eventType: 'retry_wait',
        details: {
          error_code: outcome.errorCode,
          http_status_class: outcome.httpStatusClass,
        },
      });
      break;
    }
    case 'rate_limited': {
      const retryMs = Math.max(USER_DELETION_RATE_LIMIT_FALLBACK_MS, outcome.retryAfterMs);
      const horizonMs = USER_DELETION_RATE_LIMIT_ATTENTION_MS;
      const rateLimitedSince = step.rate_limited_since
        ? new Date(step.rate_limited_since).getTime()
        : Date.now();
      if (Date.now() - rateLimitedSince >= horizonMs) {
        await moveToAttention(tx, {
          stepId: step.id,
          requestId: request.id,
          stepKey,
          hmac: await requestAuditHmac(request),
          errorCode: 'rate_limited_24h',
          windowAttempt: step.window_attempt_count,
          lifetimeAttempt: step.lifetime_attempt_count,
          rateLimitedSince: step.rate_limited_since,
          progress: outcome.progress,
        });
        break;
      }
      const delaySeconds = Math.min(
        Math.ceil(retryMs / 1000),
        Math.ceil((rateLimitedSince + horizonMs - Date.now()) / 1000)
      );
      await tx
        .update(user_deletion_steps)
        .set({
          status: UserDeletionStepStatus.RetryWait,
          available_at: sql`now() + interval '${sql.raw(String(Math.max(1, delaySeconds)))} seconds'`,
          claim_token: null,
          claimed_until: null,
          last_error_code: 'rate_limited',
          rate_limited_since: step.rate_limited_since ?? now,
          progress_json: outcome.progress ?? step.progress_json,
        })
        .where(eq(user_deletion_steps.id, step.id));
      await writeDeletionActivity(tx, {
        requestId: request.id,
        stepKey,
        eventType: 'rate_limited',
        details: {
          error_code: 'rate_limited',
          retry_at: new Date(Date.now() + retryMs).toISOString(),
        },
      });
      break;
    }
    case 'needs_attention':
      await moveToAttention(tx, {
        stepId: step.id,
        requestId: request.id,
        stepKey,
        hmac: await requestAuditHmac(request),
        errorCode: outcome.errorCode,
        resourceHmac: outcome.resourceHmac,
        windowAttempt: step.window_attempt_count,
        lifetimeAttempt: step.lifetime_attempt_count,
        progress: outcome.progress,
      });
      break;
    case 'manual_action_required':
      await tx
        .update(user_deletion_steps)
        .set({
          status: UserDeletionStepStatus.ManualActionRequired,
          claim_token: null,
          claimed_until: null,
          last_error_code: outcome.errorCode,
        })
        .where(eq(user_deletion_steps.id, step.id));
      await writeDeletionAudit(tx, {
        requestId: request.id,
        eventType: UserDeletionAuditEventType.TaskDisposition,
        targetEmailHmac: await requestAuditHmac(request),
        subjectKey: `${stepKey}:manual_action_required`,
        details: {
          step_key: stepKey,
          disposition: 'manual_action_required',
          code: outcome.errorCode,
        },
      });
      await writeDeletionActivity(tx, {
        requestId: request.id,
        stepKey,
        eventType: 'manual_action_required',
        details: { error_code: outcome.errorCode },
      });
      break;
    case 'succeeded':
    case 'not_applicable': {
      const status =
        outcome.kind === 'succeeded'
          ? UserDeletionStepStatus.Succeeded
          : UserDeletionStepStatus.NotApplicable;
      await tx
        .update(user_deletion_steps)
        .set({
          status,
          claim_token: null,
          claimed_until: null,
          last_error_code: outcome.kind === 'not_applicable' ? outcome.errorCode : null,
          rate_limited_since: null,
          progress_json:
            outcome.kind === 'succeeded' ? (outcome.progress ?? step.progress_json) : {},
        })
        .where(eq(user_deletion_steps.id, step.id));
      await writeDeletionAudit(tx, {
        requestId: request.id,
        eventType: UserDeletionAuditEventType.TaskDisposition,
        targetEmailHmac: await requestAuditHmac(request),
        subjectKey: `${stepKey}:${outcome.kind}`,
        details: { step_key: stepKey, disposition: outcome.kind },
      });
      await writeDeletionActivity(tx, {
        requestId: request.id,
        stepKey,
        eventType: outcome.kind,
        details: {
          processed_count:
            outcome.kind === 'succeeded' ? outcome.progress?.processed_count : undefined,
          scanned_count: outcome.kind === 'succeeded' ? outcome.progress?.scanned_count : undefined,
        },
      });
      break;
    }
  }

  await tx
    .update(user_deletion_requests)
    .set({ last_progress_at: now })
    .where(eq(user_deletion_requests.id, request.id));
}

export async function retryAttentionTask(params: {
  requestId: string;
  stepKey: UserDeletionStepKey;
  actorKiloUserId: string;
  reason: string;
}): Promise<boolean> {
  const reason = params.reason.trim();
  if (!reason) {
    throw new Error('Retry reason is required');
  }
  return db.transaction(async tx => {
    const [request] = await tx
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, params.requestId))
      .for('update');
    if (
      !request ||
      request.status === UserDeletionRequestStatus.Completed ||
      request.status === UserDeletionRequestStatus.Cancelled
    ) {
      return false;
    }
    const [step] = await tx
      .select()
      .from(user_deletion_steps)
      .where(
        and(
          eq(user_deletion_steps.request_id, params.requestId),
          eq(user_deletion_steps.step_key, params.stepKey)
        )
      )
      .for('update');
    if (
      !step ||
      (step.status !== UserDeletionStepStatus.NeedsAttention &&
        step.status !== UserDeletionStepStatus.ManualActionRequired)
    ) {
      return false;
    }
    await tx
      .update(user_deletion_steps)
      .set({
        status: UserDeletionStepStatus.Pending,
        available_at: sql`now()`,
        window_attempt_count: 0,
        last_error_code: null,
        claim_token: null,
        claimed_until: null,
        rate_limited_since: null,
        progress_json: resetStepProgressForRetry(step.progress_json),
      })
      .where(eq(user_deletion_steps.id, step.id));
    await writeDeletionAudit(tx, {
      requestId: params.requestId,
      eventType: UserDeletionAuditEventType.ManualRetry,
      actorKiloUserId: params.actorKiloUserId,
      targetEmailHmac: await requestAuditHmac(request),
      subjectKey: `${params.stepKey}:${crypto.randomUUID()}`,
      details: { step_key: params.stepKey, code: 'manual_retry' },
    });
    await writeDeletionActivity(tx, {
      requestId: params.requestId,
      stepKey: params.stepKey,
      eventType: 'manual_retry',
      details: { error_code: 'manual_retry' },
    });
    return true;
  });
}

function resetStepProgressForRetry(progress: UserDeletionTaskProgress): UserDeletionTaskProgress {
  const { verify_attempt_count: _resetVerifyAttempts, ...rest } = progress;
  return rest;
}

export type BulkRetryAttentionTasksResult = {
  retriedCount: number;
  remainingCount: number;
  requestIds: string[];
};

const BULK_RETRY_ERROR_CODE_RE = /^[a-z0-9_-]+$/;

export async function bulkRetryAttentionTasks(params: {
  stepKey: UserDeletionStepKey;
  errorCode: string;
  actorKiloUserId: string;
  reason: string;
  limit?: number;
}): Promise<BulkRetryAttentionTasksResult> {
  const reason = params.reason.trim();
  if (!reason) {
    throw new Error('Retry reason is required');
  }
  const errorCode = params.errorCode.trim();
  if (!errorCode) {
    throw new Error('Error code is required');
  }
  if (!BULK_RETRY_ERROR_CODE_RE.test(errorCode)) {
    throw new Error('Error code is invalid');
  }
  if (params.stepKey === UserDeletionStepKey.CsaSupportDb) {
    return { retriedCount: 0, remainingCount: 0, requestIds: [] };
  }
  const rawLimit =
    params.limit !== undefined && Number.isFinite(params.limit)
      ? Math.trunc(params.limit)
      : USER_DELETION_BULK_RETRY_MAX;
  const limit = Math.min(Math.max(rawLimit, 1), USER_DELETION_BULK_RETRY_MAX);

  return db.transaction(async tx => {
    const candidates = await tx
      .select({
        stepId: user_deletion_steps.id,
        requestId: user_deletion_steps.request_id,
      })
      .from(user_deletion_steps)
      .innerJoin(
        user_deletion_requests,
        eq(user_deletion_requests.id, user_deletion_steps.request_id)
      )
      .where(
        and(
          inArray(user_deletion_requests.status, ACTIVE_REQUEST_STATUSES),
          eq(user_deletion_steps.step_key, params.stepKey),
          ne(user_deletion_steps.step_key, UserDeletionStepKey.CsaSupportDb),
          inArray(user_deletion_steps.status, ATTENTION_TASK_STATUSES),
          eq(user_deletion_steps.last_error_code, errorCode)
        )
      )
      .orderBy(asc(user_deletion_requests.id), asc(user_deletion_steps.id))
      .limit(limit);

    if (candidates.length === 0) {
      return { retriedCount: 0, remainingCount: 0, requestIds: [] };
    }

    const candidateRequestIds = [...new Set(candidates.map(row => row.requestId))];
    const candidateStepIds = candidates.map(row => row.stepId);

    // Preserve the same lock order as retryAttentionTask/lockClaimedStep: requests first, then steps.
    const lockedRequests = await tx
      .select()
      .from(user_deletion_requests)
      .where(inArray(user_deletion_requests.id, candidateRequestIds))
      .orderBy(asc(user_deletion_requests.id))
      .for('update');
    const requestById = new Map(
      lockedRequests
        .filter(
          request =>
            request.status !== UserDeletionRequestStatus.Completed &&
            request.status !== UserDeletionRequestStatus.Cancelled
        )
        .map(request => [request.id, request])
    );

    const lockedSteps = await tx
      .select()
      .from(user_deletion_steps)
      .where(inArray(user_deletion_steps.id, candidateStepIds))
      .orderBy(asc(user_deletion_steps.id))
      .for('update');

    const eligible: Array<{ step: UserDeletionStep; request: UserDeletionRequest }> = [];
    for (const step of lockedSteps) {
      const request = requestById.get(step.request_id);
      if (
        !request ||
        step.step_key !== params.stepKey ||
        step.last_error_code !== errorCode ||
        (step.status !== UserDeletionStepStatus.NeedsAttention &&
          step.status !== UserDeletionStepStatus.ManualActionRequired)
      ) {
        continue;
      }
      eligible.push({ step, request });
    }

    const retriedRequestIds = eligible.map(({ request }) => request.id);
    if (eligible.length > 0) {
      const eligibleStepIds = eligible.map(({ step }) => step.id);
      await tx
        .update(user_deletion_steps)
        .set({
          status: UserDeletionStepStatus.Pending,
          available_at: sql`now()`,
          window_attempt_count: 0,
          last_error_code: null,
          claim_token: null,
          claimed_until: null,
          rate_limited_since: null,
          progress_json: sql`${user_deletion_steps.progress_json} - 'verify_attempt_count'`,
        })
        .where(inArray(user_deletion_steps.id, eligibleStepIds));

      const auditEvents = await Promise.all(
        eligible.map(async ({ request }) => ({
          requestId: request.id,
          eventType: UserDeletionAuditEventType.ManualRetry,
          actorKiloUserId: params.actorKiloUserId,
          targetEmailHmac: await requestAuditHmac(request),
          subjectKey: `${params.stepKey}:${crypto.randomUUID()}`,
          details: { step_key: params.stepKey, code: 'manual_retry' },
        }))
      );
      await writeDeletionAudits(tx, auditEvents);
      await writeDeletionActivities(
        tx,
        eligible.map(({ request }) => ({
          requestId: request.id,
          stepKey: params.stepKey,
          eventType: 'manual_retry',
          details: { error_code: 'manual_retry' },
        }))
      );
    }

    const [remainingRow] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(user_deletion_steps)
      .innerJoin(
        user_deletion_requests,
        eq(user_deletion_requests.id, user_deletion_steps.request_id)
      )
      .where(
        and(
          inArray(user_deletion_requests.status, ACTIVE_REQUEST_STATUSES),
          eq(user_deletion_steps.step_key, params.stepKey),
          ne(user_deletion_steps.step_key, UserDeletionStepKey.CsaSupportDb),
          inArray(user_deletion_steps.status, ATTENTION_TASK_STATUSES),
          eq(user_deletion_steps.last_error_code, errorCode)
        )
      );

    return {
      retriedCount: retriedRequestIds.length,
      remainingCount: Number(remainingRow?.count ?? 0) || 0,
      requestIds: retriedRequestIds,
    };
  });
}

export async function retryBlockedPreflight(params: {
  requestId: string;
  actorKiloUserId: string;
  reason: string;
}): Promise<boolean> {
  if (!params.reason.trim()) {
    throw new Error('Retry reason is required');
  }
  return db.transaction(async tx => {
    const [request] = await tx
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, params.requestId))
      .for('update');
    if (
      !request ||
      request.status !== UserDeletionRequestStatus.Pending ||
      !request.preflight_attention_code
    ) {
      return false;
    }
    await tx
      .update(user_deletion_requests)
      .set({
        preflight_attention_code: null,
        last_progress_at: sql`now()`,
      })
      .where(eq(user_deletion_requests.id, params.requestId));
    await writeDeletionAudit(tx, {
      requestId: params.requestId,
      eventType: UserDeletionAuditEventType.ManualRetry,
      actorKiloUserId: params.actorKiloUserId,
      targetEmailHmac: await requestAuditHmac(request),
      subjectKey: `preflight:${crypto.randomUUID()}`,
      details: { code: 'preflight_retry' },
    });
    await writeDeletionActivity(tx, {
      requestId: params.requestId,
      eventType: 'manual_retry',
      details: { error_code: 'preflight_retry' },
    });
    return true;
  });
}

export type PersistPreflightOutcomeResult =
  | {
      kind: 'applied';
      outcome: DeletionPreflightOutcome;
      accessDisabledUserId?: string;
      postCommitInvalidation?: () => void;
    }
  | { kind: 'skipped'; reason: 'not_found' | 'not_pending' | 'already_blocked' };

export async function persistPreflightOutcomeTx(
  tx: DrizzleTransaction,
  request: UserDeletionRequest,
  outcome: DeletionPreflightOutcome,
  {
    preparedAccess,
    hashOpenAiIdentity = null,
  }: {
    preparedAccess?: { subject: string; nowIso: string };
    hashOpenAiIdentity?: PreparedOpenAiIdentityHasher | null;
  } = {}
): Promise<PersistPreflightOutcomeResult> {
  if (outcome.kind === 'skipped') {
    return { kind: 'skipped', reason: outcome.reason };
  }

  if (outcome.kind === 'needs_attention') {
    await tx
      .update(user_deletion_requests)
      .set({
        preflight_attention_code: outcome.errorCode,
        last_progress_at: sql`now()`,
      })
      .where(eq(user_deletion_requests.id, request.id));
    await writeDeletionAudit(tx, {
      requestId: request.id,
      eventType: UserDeletionAuditEventType.PreflightDisposition,
      actorKiloUserId: request.requested_by_kilo_user_id,
      targetEmailHmac: await requestAuditHmac(request),
      subjectKey: `preflight:${outcome.errorCode}:${crypto.randomUUID()}`,
      details: { disposition: 'needs_attention', code: outcome.errorCode },
    });
    await writeDeletionActivity(tx, {
      requestId: request.id,
      eventType: 'preflight_needs_attention',
      details: { error_code: outcome.errorCode },
    });
    return { kind: 'applied', outcome };
  }

  const adoptedUserId = outcome.adoptedUserId;
  let postCommitInvalidation: (() => void) | undefined;
  if (adoptedUserId) {
    if (preparedAccess && preparedAccess.subject !== adoptedUserId)
      throw new Error('Deletion authority target changed');
    postCommitInvalidation = await disableUserAccessForDeletion(tx, {
      userId: adoptedUserId,
      requestedByKiloUserId: request.requested_by_kilo_user_id,
      nowIso: preparedAccess?.nowIso ?? new Date().toISOString(),
      prepared: preparedAccess !== undefined,
      hashOpenAiIdentity,
    });
  }

  const resolution = adoptedUserId
    ? UserDeletionCloudSubjectResolution.CurrentUser
    : request.cloud_subject_resolution;

  await writeDeletionAudit(tx, {
    requestId: request.id,
    eventType: adoptedUserId
      ? UserDeletionAuditEventType.AccessDisabled
      : UserDeletionAuditEventType.AccessAbsent,
    actorKiloUserId: request.requested_by_kilo_user_id,
    targetEmailHmac: await requestAuditHmac(request),
    subjectKey: 'request',
    details: { code: adoptedUserId ? 'access_disabled' : 'access_absent' },
  });

  await tx
    .update(user_deletion_requests)
    .set({
      status: UserDeletionRequestStatus.InProgress,
      user_id: adoptedUserId ?? request.user_id,
      cloud_subject_resolution: resolution,
      last_progress_at: sql`now()`,
      preflight_attention_code: null,
    })
    .where(eq(user_deletion_requests.id, request.id));

  return {
    kind: 'applied',
    outcome,
    ...(adoptedUserId ? { accessDisabledUserId: adoptedUserId, postCommitInvalidation } : {}),
  };
}

export async function persistRejectedPreflight(requestId: string): Promise<boolean> {
  return db.transaction(async tx => {
    const [request] = await tx
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, requestId))
      .for('update');
    if (!request || request.status !== UserDeletionRequestStatus.Pending) {
      return false;
    }
    if (request.preflight_attention_code) {
      return false;
    }
    const result = await persistPreflightOutcomeTx(tx, request, {
      kind: 'needs_attention',
      errorCode: 'preflight_throw',
    });
    return result.kind === 'applied';
  });
}

export async function markTaskManuallyVerified(params: {
  requestId: string;
  stepKey: UserDeletionStepKey;
  actorKiloUserId: string;
  reason: string;
  evidence: string;
}): Promise<boolean> {
  const reason = params.reason.trim();
  const evidence = params.evidence.trim();
  if (!reason || !evidence) {
    throw new Error('Manual verification requires reason and evidence');
  }
  if (/@/.test(reason) || /@/.test(evidence)) {
    throw new Error('Manual verification evidence must not contain email addresses');
  }
  const marked = await db.transaction(async tx => {
    const [request] = await tx
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, params.requestId))
      .for('update');
    if (
      !request ||
      request.status === UserDeletionRequestStatus.Completed ||
      request.status === UserDeletionRequestStatus.Cancelled
    ) {
      return false;
    }
    const entry = catalogEntryFor(request.catalog_version, params.stepKey);
    if (!entry.allowsManualVerification) return false;
    const [step] = await tx
      .select()
      .from(user_deletion_steps)
      .where(
        and(
          eq(user_deletion_steps.request_id, params.requestId),
          eq(user_deletion_steps.step_key, params.stepKey)
        )
      )
      .for('update');
    if (
      !step ||
      (step.status !== UserDeletionStepStatus.NeedsAttention &&
        step.status !== UserDeletionStepStatus.ManualActionRequired)
    ) {
      return false;
    }
    const manual: UserDeletionManualEvidence = {
      reason,
      evidence,
      actor_kilo_user_id: params.actorKiloUserId,
      recorded_at: new Date().toISOString(),
    };
    await tx
      .update(user_deletion_steps)
      .set({
        status: UserDeletionStepStatus.ManuallyVerified,
        claim_token: null,
        claimed_until: null,
        last_error_code: null,
        manual_evidence_json: manual,
      })
      .where(eq(user_deletion_steps.id, step.id));
    await writeDeletionAudit(tx, {
      requestId: params.requestId,
      eventType: UserDeletionAuditEventType.ManualAction,
      actorKiloUserId: params.actorKiloUserId,
      targetEmailHmac: await requestAuditHmac(request),
      subjectKey: `${params.stepKey}:manually_verified`,
      details: { step_key: params.stepKey, disposition: 'manually_verified' },
    });
    return true;
  });
  if (marked) {
    await advanceDeletionGates(params.requestId);
  }
  return marked;
}

async function moveToAttention(
  tx: DrizzleTransaction,
  params: {
    stepId: string;
    requestId: string;
    stepKey: UserDeletionStepKey;
    hmac: string;
    errorCode: string;
    resourceHmac?: string;
    windowAttempt: number;
    lifetimeAttempt: number;
    rateLimitedSince?: string | null;
    progress?: UserDeletionTaskProgress;
  }
): Promise<void> {
  await tx
    .update(user_deletion_steps)
    .set({
      status: UserDeletionStepStatus.NeedsAttention,
      claim_token: null,
      claimed_until: null,
      window_attempt_count: params.windowAttempt,
      lifetime_attempt_count: params.lifetimeAttempt,
      last_error_code: params.errorCode,
      rate_limited_since: params.rateLimitedSince ?? null,
      ...(params.progress ? { progress_json: params.progress } : {}),
    })
    .where(eq(user_deletion_steps.id, params.stepId));
  await writeDeletionAudit(tx, {
    requestId: params.requestId,
    eventType: UserDeletionAuditEventType.TaskDisposition,
    targetEmailHmac: params.hmac,
    subjectKey: `${params.stepKey}:needs_attention`,
    details: { step_key: params.stepKey, disposition: 'needs_attention', code: params.errorCode },
  });
  await writeDeletionActivity(tx, {
    requestId: params.requestId,
    stepKey: params.stepKey,
    eventType: 'needs_attention',
    details: { error_code: params.errorCode, resource_hmac: params.resourceHmac },
  });
}
