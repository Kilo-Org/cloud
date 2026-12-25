import { and, asc, eq, inArray } from 'drizzle-orm';
import { api_request_log_2 } from '@kilocode/db/schema';
import type { UserDeletionTaskProgress } from '@kilocode/db/schema-types';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { USER_DELETION_RESOURCE_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import {
  apiRequestLogBlobKey,
  deleteApiRequestLogBlobs,
} from '@kilocode/web-shared/lib/r2/api-request-log';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import {
  continueIfLowTime,
  incrementProcessed,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';

const API_REQUEST_LOG_DELETE_BATCH_SIZE = Math.max(USER_DELETION_RESOURCE_BATCH_SIZE, 250);

export const handleApiRequestLogs: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  let progress: UserDeletionTaskProgress = step.progress_json;

  for (;;) {
    const stop = continueIfLowTime(context, progress);
    if (stop) return stop;

    try {
      const rows = await db
        .select({ id: api_request_log_2.id, created_at: api_request_log_2.created_at })
        .from(api_request_log_2)
        .where(eq(api_request_log_2.kilo_user_id, userId))
        .orderBy(asc(api_request_log_2.created_at), asc(api_request_log_2.id))
        .limit(API_REQUEST_LOG_DELETE_BATCH_SIZE);
      if (rows.length === 0) break;

      // Delete bodies before rows so a storage failure leaves the rows in place for a retry
      // instead of orphaning objects.
      await deleteApiRequestLogBlobs(rows.map(apiRequestLogBlobKey));
      const result = await db.delete(api_request_log_2).where(
        and(
          eq(api_request_log_2.kilo_user_id, userId),
          inArray(
            api_request_log_2.id,
            rows.map(row => row.id)
          )
        )
      );
      const deleted = result?.rowCount ?? 0;
      if (deleted > 0) progress = incrementProcessed(progress, deleted);
      if (rows.length < API_REQUEST_LOG_DELETE_BATCH_SIZE) break;
    } catch {
      return {
        kind: 'retry',
        errorCode: 'api_request_logs_delete_failed',
        httpStatusClass: 'error',
        progress,
      };
    }
  }

  return (progress.processed_count ?? 0) > 0
    ? { kind: 'succeeded', progress }
    : { kind: 'not_applicable' };
};
