import { eraseKFactoryUserData } from '@/lib/kfactory/erasure';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import { kfactoryEnabled, withKFactoryDatabase } from '@/lib/kfactory/runtime';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import {
  continueIfLowTime,
  incrementProcessed,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';

export const handleKfactoryData: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };
  if (!kfactoryEnabled()) return { kind: 'not_applicable' };

  const stop = continueIfLowTime(context, step.progress_json);
  if (stop) return stop;

  try {
    const store = await kfactoryBlobStore();
    const result = await withKFactoryDatabase(db => eraseKFactoryUserData(userId, { db, store }));
    if (result.deletedRows === 0) return { kind: 'not_applicable' };
    return {
      kind: 'succeeded',
      progress: incrementProcessed(step.progress_json, result.deletedRows),
    };
  } catch {
    return {
      kind: 'retry',
      errorCode: 'kfactory_data_delete_failed',
      httpStatusClass: 'error',
      progress: step.progress_json,
    };
  }
};
