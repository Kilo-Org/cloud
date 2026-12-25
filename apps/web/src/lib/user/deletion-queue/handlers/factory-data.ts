import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import {
  continueIfLowTime,
  incrementProcessed,
  secretReadFailureOutcome,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';
import {
  USER_DELETION_PROVIDER_TIMEOUT_MS,
  USER_DELETION_RESOURCE_BATCH_SIZE,
  USER_DELETION_STOP_STARTING_RESERVE_MS,
} from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import { KFactoryConfigurationError } from '@/lib/kfactory/errors';
import { KFactoryBlobPurgeError, purgeKFactoryUser } from '@/lib/kfactory/purge-user';
import { kfactoryEnabled, withKFactoryEraseDatabase } from '@/lib/kfactory/runtime';
import { getPostgresErrorCode } from '@/lib/db-errors';
import type {
  DeletionHandlerContext,
  DeletionHandlerOutcome,
} from '@/lib/user/deletion-queue/deletion-types';
import type { UserDeletionTaskProgress } from '@kilocode/db/schema-types';

const CONFIGURATION_SQLSTATES: ReadonlySet<string> = new Set(['42501', '28P01', '3D000']);

function isConfigurationError(error: unknown): boolean {
  if (error instanceof KFactoryConfigurationError) return true;
  const code = getPostgresErrorCode(error);
  if (code !== null && CONFIGURATION_SQLSTATES.has(code)) return true;
  return (
    error instanceof Error &&
    (error.message.includes('requires a') ||
      error.message.includes('KFactory is disabled') ||
      error.message.includes('KFactory Blob requires'))
  );
}

function factoryFailure(
  error: unknown,
  progress: UserDeletionTaskProgress
): DeletionHandlerOutcome {
  if (error instanceof KFactoryBlobPurgeError) {
    const partial = error.blobsDeleted + error.recordsDeleted;
    return {
      kind: 'retry',
      errorCode: 'factory_blob_delete_failed',
      httpStatusClass: 'error',
      progress: partial > 0 ? incrementProcessed(progress, partial) : progress,
    };
  }
  const secretOutcome = secretReadFailureOutcome(error);
  if (secretOutcome) return { ...secretOutcome, progress };
  if (isConfigurationError(error)) {
    return { kind: 'needs_attention', errorCode: 'configuration_missing', progress };
  }
  return {
    kind: 'retry',
    errorCode: 'factory_data_purge_failed',
    httpStatusClass: 'error',
    progress,
  };
}

function blobOperationSignal(context: DeletionHandlerContext): AbortSignal {
  const budgetMs = Math.max(
    1,
    Math.min(
      USER_DELETION_PROVIDER_TIMEOUT_MS,
      context.remainingMs() - USER_DELETION_STOP_STARTING_RESERVE_MS
    )
  );
  return AbortSignal.any([context.signal, AbortSignal.timeout(budgetMs)]);
}

export const handleFactoryData: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  const prior = step.progress_json;
  const hadProgress = (prior.processed_count ?? 0) > 0 || (prior.scanned_count ?? 0) > 0;
  if (!kfactoryEnabled()) {
    return hadProgress ? { kind: 'succeeded', progress: prior } : { kind: 'not_applicable' };
  }

  const stop = continueIfLowTime(context, prior);
  if (stop) return stop;

  try {
    const store = await kfactoryBlobStore();
    const result = await withKFactoryEraseDatabase(db =>
      purgeKFactoryUser(db, store, userId, {
        batchSize: USER_DELETION_RESOURCE_BATCH_SIZE,
        shouldStop: () =>
          context.signal.aborted || context.remainingMs() <= USER_DELETION_STOP_STARTING_RESERVE_MS,
        getAbortSignal: () => blobOperationSignal(context),
      })
    );
    const deleted = result.blobsDeleted + result.recordsDeleted;
    const progress = deleted > 0 ? incrementProcessed(prior, deleted) : prior;
    if (result.hasMore) return { kind: 'continue', progress };
    if (deleted === 0 && !hadProgress) return { kind: 'not_applicable' };
    return { kind: 'succeeded', progress };
  } catch (error) {
    return factoryFailure(error, prior);
  }
};
