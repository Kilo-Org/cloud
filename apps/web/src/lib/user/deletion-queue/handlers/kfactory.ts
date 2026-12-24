import {
  continueIfLowTime,
  configurationMissing,
  incrementProcessed,
  shouldStopStarting,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import { KFactoryBlobDeleteError, eraseKFactoryUserData } from '@/lib/kfactory/erasure';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import { kfactoryEnabled, withKFactoryDatabase } from '@/lib/kfactory/runtime';

function isKFactoryConfigurationMissing(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.startsWith('KFactory Blob requires') ||
      error.message.startsWith('KFactory requires a PostgreSQL connection'))
  );
}

export const handleKFactoryData: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  const progress = step.progress_json;
  const stop = continueIfLowTime(context, progress);
  if (stop) return stop;

  if (!kfactoryEnabled()) {
    return (progress.processed_count ?? 0) > 0
      ? { kind: 'succeeded', progress }
      : { kind: 'not_applicable' };
  }

  try {
    const result = await withKFactoryDatabase(db =>
      eraseKFactoryUserData({
        db,
        userId,
        getBlobStore: kfactoryBlobStore,
        shouldStop: () => shouldStopStarting(context),
      })
    );

    if (result.kind === 'not_applicable') {
      return (progress.processed_count ?? 0) > 0
        ? { kind: 'succeeded', progress }
        : { kind: 'not_applicable' };
    }
    if (result.kind === 'continue') {
      return {
        kind: 'continue',
        progress:
          result.processedCount > 0
            ? incrementProcessed(progress, result.processedCount)
            : progress,
      };
    }
    const nextProgress = incrementProcessed(progress, result.processedCount);
    delete nextProgress.page_offset;
    return {
      kind: 'succeeded',
      progress: nextProgress,
    };
  } catch (error) {
    if (isKFactoryConfigurationMissing(error)) return configurationMissing();
    if (error instanceof KFactoryBlobDeleteError) {
      return {
        kind: 'retry',
        errorCode: 'kfactory_blob_delete_failed',
        httpStatusClass: 'error',
        progress,
      };
    }
    return {
      kind: 'retry',
      errorCode: 'kfactory_erasure_failed',
      httpStatusClass: 'error',
      progress,
    };
  }
};
