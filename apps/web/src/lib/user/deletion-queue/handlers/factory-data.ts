import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import { deleteKFactoryOwnerData } from '@/lib/kfactory/delete-owner-data';
import { kfactoryEnabled, withKFactoryDatabase } from '@/lib/kfactory/runtime';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import type { DeletionHandlerOutcome } from '@/lib/user/deletion-queue/deletion-types';
import {
  continueIfLowTime,
  incrementProcessed,
  shouldStopStarting,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';

export const handleFactoryData: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };
  if (!kfactoryEnabled()) return { kind: 'not_applicable' };
  const stop = continueIfLowTime(context, step.progress_json);
  if (stop) return stop;

  let progress = step.progress_json;
  let outcome: DeletionHandlerOutcome;
  try {
    const result = await withKFactoryDatabase(async db => {
      const store = await kfactoryBlobStore();
      return deleteKFactoryOwnerData({
        db,
        store,
        ownerId: userId,
        shouldStop: () => shouldStopStarting(context),
        onDeleted: deleted => {
          progress = incrementProcessed(progress, deleted);
        },
      });
    });
    outcome = result.done
      ? (progress.processed_count ?? 0) > 0
        ? { kind: 'succeeded', progress }
        : { kind: 'not_applicable' }
      : { kind: 'continue', progress };
  } catch {
    outcome = {
      kind: 'retry',
      errorCode: 'factory_data_delete_failed',
      httpStatusClass: 'error',
      progress,
    };
  }
  return outcome;
};
