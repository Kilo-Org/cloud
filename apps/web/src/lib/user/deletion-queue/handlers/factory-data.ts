import { USER_DELETION_RESOURCE_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import {
  continueIfLowTime,
  incrementProcessed,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';
import { eraseKFactoryOwnerData } from '@/lib/kfactory/erasure';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import { kfactoryEnabled, withKFactoryDatabase } from '@/lib/kfactory/runtime';

export const handleFactoryData: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  if (!kfactoryEnabled()) return { kind: 'not_applicable' };

  let progress = step.progress_json;
  const stop = continueIfLowTime(context, progress);
  if (stop) return stop;

  try {
    const store = await kfactoryBlobStore();
    const result = await withKFactoryDatabase(db =>
      eraseKFactoryOwnerData(db, store, userId, {
        batchSize: USER_DELETION_RESOURCE_BATCH_SIZE,
        shouldContinue: () => continueIfLowTime(context, progress) === null,
      })
    );
    if (result.deletedRecords > 0) progress = incrementProcessed(progress, result.deletedRecords);
    if (!result.complete) return { kind: 'continue', progress };
    if (
      result.deletedRecords === 0 &&
      result.deletedBlobs === 0 &&
      (progress.processed_count ?? 0) === 0
    ) {
      return { kind: 'not_applicable' };
    }
    return { kind: 'succeeded', progress };
  } catch {
    return {
      kind: 'retry',
      errorCode: 'factory_data_erasure_failed',
      httpStatusClass: 'error',
      ...(progress.processed_count ? { progress } : {}),
    };
  }
};
