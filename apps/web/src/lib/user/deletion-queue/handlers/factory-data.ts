import type { UserDeletionTaskProgress } from '@kilocode/db/schema-types';
import { stsSecretReadFailureReason } from '@kilocode/web-shared/lib/sts-secret-read-failure';
import { eraseKFactoryOwnerData } from '@/lib/kfactory/runtime';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import {
  configurationMissing,
  continueIfLowTime,
  incrementProcessed,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';
import type { DeletionHandlerOutcome } from '@/lib/user/deletion-queue/deletion-types';

const TRANSIENT_SECRET_READ_REASONS: ReadonlySet<string> = new Set([
  'unavailable',
  'transport',
  'load',
]);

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

function isConfigurationError(error: unknown): boolean {
  return (
    !!error &&
    typeof error === 'object' &&
    'name' in error &&
    error.name === 'KFactoryConfigurationError'
  );
}

function erasureErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

function partialDeletedRows(error: unknown): number {
  if (!error || typeof error !== 'object' || !('deletedRows' in error)) return 0;
  const value = (error as { deletedRows?: unknown }).deletedRows;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function erasureFailureOutcome(
  error: unknown,
  progress: UserDeletionTaskProgress | undefined
): DeletionHandlerOutcome {
  if (isConfigurationError(error)) {
    return progress
      ? { kind: 'needs_attention', errorCode: 'configuration_missing', progress }
      : configurationMissing();
  }
  const code = erasureErrorCode(error);
  if (code === 'blob_delete_failed' || code === 'blob_delete_timeout') {
    return code === 'blob_delete_timeout'
      ? retryOutcome('factory_data_timeout', 'timeout', progress)
      : retryOutcome('factory_blob_delete_failed', 'error', progress);
  }
  if (code === 'database_delete_timeout') {
    return retryOutcome('factory_data_timeout', 'timeout', progress);
  }
  if (code === 'database_delete_failed') {
    return retryOutcome('factory_database_delete_failed', 'error', progress);
  }
  if (isAbortError(error)) {
    return retryOutcome('factory_data_timeout', 'timeout', progress);
  }
  if (TRANSIENT_SECRET_READ_REASONS.has(stsSecretReadFailureReason(error))) {
    return retryOutcome('factory_secret_read_failed', 'error', progress);
  }
  return retryOutcome('factory_data_failed', 'error', progress);
}

export const handleFactoryData: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  const persistedProgress = step.progress_json ?? {};
  const stop = continueIfLowTime(context, persistedProgress);
  if (stop) return stop;

  const priorProgress = startedProgress(persistedProgress);
  try {
    const result = await eraseKFactoryOwnerData(userId, {
      signal: context.signal,
      remainingMs: context.remainingMs,
    });
    const progress =
      result.deletedRows > 0
        ? incrementProcessed(persistedProgress, result.deletedRows)
        : persistedProgress;
    if (!result.completed) {
      const started = startedProgress(progress);
      return started ? { kind: 'continue', progress: started } : { kind: 'continue' };
    }
    if (result.deletedRows > 0) {
      return { kind: 'succeeded', progress };
    }
    if (result.deletedBlobs > 0) {
      return (persistedProgress.processed_count ?? 0) > 0
        ? { kind: 'succeeded', progress: persistedProgress }
        : { kind: 'succeeded' };
    }
    return (persistedProgress.processed_count ?? 0) > 0
      ? { kind: 'succeeded', progress: persistedProgress }
      : { kind: 'not_applicable' };
  } catch (error) {
    const partialRows = partialDeletedRows(error);
    const progress =
      partialRows > 0 ? incrementProcessed(persistedProgress, partialRows) : priorProgress;
    return erasureFailureOutcome(error, progress);
  }
};
