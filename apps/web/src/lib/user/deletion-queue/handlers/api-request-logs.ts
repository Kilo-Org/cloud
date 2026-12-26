import { asc, eq, inArray } from 'drizzle-orm';
import { api_request_log_2 } from '@kilocode/db/schema';
import type { UserDeletionTaskProgress } from '@kilocode/db/schema-types';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  apiRequestLogBlobKey,
  assertApiRequestLogStorageConfigured,
  deleteApiRequestLogBlobs,
} from '@kilocode/web-shared/lib/r2/api-request-log';
import {
  USER_DELETION_API_REQUEST_LOG_BATCH_SIZE,
  USER_DELETION_API_REQUEST_LOG_PAGE_TIMEOUT_MS,
} from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { getPostgresErrorCode } from '@/lib/db-errors';
import {
  MAX_LOCK_TIMEOUT_MS,
  batchTimeoutStatement,
  resolveBatchTimeouts,
} from '@/lib/retention-batch';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import type {
  DeletionHandlerContext,
  DeletionHandlerOutcome,
} from '@/lib/user/deletion-queue/deletion-types';
import {
  configurationMissing,
  continueIfLowTime,
  incrementProcessed,
  providerAbortSignal,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';

type BatchErasureResult =
  | { kind: 'empty' }
  | { kind: 'deleted'; selected: number; deleted: number }
  | { kind: 'outcome'; outcome: DeletionHandlerOutcome };

function startedProgress(progress: UserDeletionTaskProgress): UserDeletionTaskProgress | undefined {
  return (progress.processed_count ?? 0) > 0 ? progress : undefined;
}

function retryOutcome(
  errorCode: string,
  httpStatusClass: string,
  progress: UserDeletionTaskProgress | undefined
): DeletionHandlerOutcome {
  return {
    kind: 'retry',
    errorCode,
    httpStatusClass,
    ...(progress ? { progress } : {}),
  };
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('name' in error)) return false;
  return error.name === 'AbortError' || error.name === 'TimeoutError';
}

function isStorageNotConfiguredError(error: unknown): boolean {
  return (
    !!error &&
    typeof error === 'object' &&
    'name' in error &&
    error.name === 'ApiRequestLogStorageNotConfiguredError'
  );
}

function blobFailureOutcome(
  error: unknown,
  context: DeletionHandlerContext,
  progress: UserDeletionTaskProgress | undefined
): DeletionHandlerOutcome {
  if (isStorageNotConfiguredError(error)) {
    return progress
      ? { kind: 'needs_attention', errorCode: 'configuration_missing', progress }
      : configurationMissing();
  }
  if (context.signal.aborted || isAbortError(error)) {
    return retryOutcome('api_request_log_blob_delete_timeout', 'timeout', progress);
  }
  return retryOutcome('api_request_log_blob_delete_failed', 'error', progress);
}

function databaseFailureOutcome(
  error: unknown,
  progress: UserDeletionTaskProgress | undefined
): DeletionHandlerOutcome {
  if (getPostgresErrorCode(error) === '57014') {
    return retryOutcome('api_request_log_delete_timeout', 'timeout', progress);
  }
  return retryOutcome('api_request_log_delete_failed', 'error', progress);
}

async function deleteBatch(
  userId: string,
  context: DeletionHandlerContext,
  progress: UserDeletionTaskProgress | undefined
): Promise<BatchErasureResult> {
  const timeouts = resolveBatchTimeouts(context.remainingMs(), {
    maxStatementTimeoutMs: USER_DELETION_API_REQUEST_LOG_PAGE_TIMEOUT_MS,
    maxLockTimeoutMs: MAX_LOCK_TIMEOUT_MS,
  });
  try {
    return await db.transaction(async tx => {
      await tx.execute(batchTimeoutStatement(timeouts));
      const rows = await tx
        .select({ id: api_request_log_2.id, created_at: api_request_log_2.created_at })
        .from(api_request_log_2)
        .where(eq(api_request_log_2.kilo_user_id, userId))
        .orderBy(asc(api_request_log_2.created_at), asc(api_request_log_2.id))
        .limit(USER_DELETION_API_REQUEST_LOG_BATCH_SIZE);
      if (rows.length === 0) return { kind: 'empty' as const };

      try {
        await deleteApiRequestLogBlobs(rows.map(apiRequestLogBlobKey), {
          signal: providerAbortSignal(context),
        });
      } catch (error) {
        return {
          kind: 'outcome' as const,
          outcome: blobFailureOutcome(error, context, progress),
        };
      }

      const result = await tx.delete(api_request_log_2).where(
        inArray(
          api_request_log_2.id,
          rows.map(row => row.id)
        )
      );
      return { kind: 'deleted' as const, selected: rows.length, deleted: result.rowCount ?? 0 };
    });
  } catch (error) {
    return { kind: 'outcome', outcome: databaseFailureOutcome(error, progress) };
  }
}

export const handleApiRequestLogs: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  const persistedProgress = step.progress_json ?? {};
  const stop = continueIfLowTime(context, persistedProgress);
  if (stop) return stop;

  try {
    await assertApiRequestLogStorageConfigured();
  } catch (error) {
    const progress = startedProgress(persistedProgress);
    if (isStorageNotConfiguredError(error)) {
      return progress
        ? { kind: 'needs_attention', errorCode: 'configuration_missing', progress }
        : configurationMissing();
    }
    return retryOutcome('api_request_log_storage_failed', 'error', progress);
  }

  let progress = persistedProgress;
  for (;;) {
    const lowTime = continueIfLowTime(context, progress);
    if (lowTime) return lowTime;

    const batch = await deleteBatch(userId, context, startedProgress(progress));
    if (batch.kind === 'outcome') return batch.outcome;
    if (batch.kind === 'empty') {
      return (progress.processed_count ?? 0) > 0
        ? { kind: 'succeeded', progress }
        : { kind: 'not_applicable' };
    }

    if (batch.deleted > 0) {
      progress = incrementProcessed(progress, batch.deleted);
    }
    if (batch.selected < USER_DELETION_API_REQUEST_LOG_BATCH_SIZE) {
      return (progress.processed_count ?? 0) > 0
        ? { kind: 'succeeded', progress }
        : { kind: 'not_applicable' };
    }
  }
};
