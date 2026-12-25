import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import {
  continueIfLowTime,
  incrementProcessed,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';
import {
  isRetryableSecretUnavailableError,
  isSecretUnavailableError,
} from '@kilocode/web-shared/lib/server-secret';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import { KFactoryBlobPurgeError, purgeKFactoryUser } from '@/lib/kfactory/purge-user';
import { kfactoryEnabled, withKFactoryDatabase } from '@/lib/kfactory/runtime';
import type { DeletionHandlerOutcome } from '@/lib/user/deletion-queue/deletion-types';
import type { UserDeletionTaskProgress } from '@kilocode/db/schema-types';

function isConfigurationError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.includes('requires a') || error.message.includes('KFactory is disabled'))
  );
}

function factoryFailure(
  error: unknown,
  progress: UserDeletionTaskProgress
): DeletionHandlerOutcome {
  if (error instanceof KFactoryBlobPurgeError) {
    return {
      kind: 'retry',
      errorCode: 'factory_blob_delete_failed',
      httpStatusClass: 'error',
      progress,
    };
  }
  if (isRetryableSecretUnavailableError(error)) {
    return {
      kind: 'retry',
      errorCode: 'secret_read_failed',
      httpStatusClass: 'error',
      progress,
    };
  }
  if (isSecretUnavailableError(error) || isConfigurationError(error)) {
    return { kind: 'needs_attention', errorCode: 'configuration_missing', progress };
  }
  return {
    kind: 'retry',
    errorCode: 'factory_data_purge_failed',
    httpStatusClass: 'error',
    progress,
  };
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
    const result = await withKFactoryDatabase(db => purgeKFactoryUser(db, store, userId));
    if (result.blobsDeleted === 0 && result.recordsDeleted === 0) {
      return hadProgress ? { kind: 'succeeded', progress: prior } : { kind: 'not_applicable' };
    }
    return {
      kind: 'succeeded',
      progress: incrementProcessed(prior, result.blobsDeleted + result.recordsDeleted),
    };
  } catch (error) {
    return factoryFailure(error, prior);
  }
};
