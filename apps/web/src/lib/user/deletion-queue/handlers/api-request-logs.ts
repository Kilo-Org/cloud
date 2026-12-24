import { asc, eq, inArray } from 'drizzle-orm';
import { api_request_log_2 } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { USER_DELETION_RESOURCE_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import {
  apiRequestLogBlobKey,
  deleteApiRequestLogBlobs,
} from '@kilocode/web-shared/lib/r2/api-request-log';
import {
  configurationMissing,
  continueIfLowTime,
  incrementProcessed,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';

function isRequestLogStorageConfigurationError(error: unknown): boolean {
  return error instanceof Error && /environment variable is required/.test(error.message);
}

export const handleApiRequestLogs: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  const progress = step.progress_json;
  const stop = continueIfLowTime(context, progress);
  if (stop) return stop;

  let rows: { id: string; created_at: string }[];
  try {
    rows = await db
      .select({ id: api_request_log_2.id, created_at: api_request_log_2.created_at })
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, userId))
      .orderBy(asc(api_request_log_2.created_at), asc(api_request_log_2.id))
      .limit(USER_DELETION_RESOURCE_BATCH_SIZE + 1);
  } catch {
    return {
      kind: 'retry',
      errorCode: 'api_request_log_query_failed',
      httpStatusClass: 'error',
      progress,
    };
  }

  const batch = rows.slice(0, USER_DELETION_RESOURCE_BATCH_SIZE);
  const hasMore = rows.length > USER_DELETION_RESOURCE_BATCH_SIZE;
  if (batch.length === 0) {
    return (progress.processed_count ?? 0) > 0
      ? { kind: 'succeeded', progress }
      : { kind: 'not_applicable' };
  }

  try {
    await deleteApiRequestLogBlobs(batch.map(apiRequestLogBlobKey));
  } catch (error) {
    if (isRequestLogStorageConfigurationError(error)) return configurationMissing();
    return {
      kind: 'retry',
      errorCode: 'api_request_log_blob_delete_failed',
      httpStatusClass: 'error',
      progress,
    };
  }

  const afterBlobs = continueIfLowTime(context, progress);
  if (afterBlobs) return { kind: 'continue', progress };

  const ids = batch.map(row => row.id);
  try {
    await db.delete(api_request_log_2).where(inArray(api_request_log_2.id, ids));
  } catch {
    return {
      kind: 'retry',
      errorCode: 'api_request_log_row_delete_failed',
      httpStatusClass: 'error',
      progress,
    };
  }
  const nextProgress = incrementProcessed(progress, batch.length);
  if (hasMore) return { kind: 'continue', progress: nextProgress };

  try {
    const [remaining] = await db
      .select({ id: api_request_log_2.id })
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, userId))
      .limit(1);
    return remaining
      ? { kind: 'continue', progress: nextProgress }
      : { kind: 'succeeded', progress: nextProgress };
  } catch {
    return {
      kind: 'retry',
      errorCode: 'api_request_log_query_failed',
      httpStatusClass: 'error',
      progress: nextProgress,
    };
  }
};
