import { and, asc, eq, inArray } from 'drizzle-orm';
import { api_request_log_2 } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  apiRequestLogBlobKey,
  deleteApiRequestLogBlobs,
} from '@kilocode/web-shared/lib/r2/api-request-log';
import { USER_DELETION_RESOURCE_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import {
  continueIfLowTime,
  incrementProcessed,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';

export const handleApiRequestLogs: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  let progress = step.progress_json;
  while (true) {
    const stop = continueIfLowTime(context, progress);
    if (stop) return stop;

    const rows = await db
      .select({ id: api_request_log_2.id, created_at: api_request_log_2.created_at })
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, userId))
      .orderBy(asc(api_request_log_2.created_at), asc(api_request_log_2.id))
      .limit(USER_DELETION_RESOURCE_BATCH_SIZE);

    if (rows.length === 0) {
      return (progress?.processed_count ?? 0) > 0
        ? { kind: 'succeeded', progress }
        : { kind: 'not_applicable' };
    }

    try {
      await deleteApiRequestLogBlobs(rows.map(apiRequestLogBlobKey));
    } catch {
      return {
        kind: 'retry',
        errorCode: 'api_request_log_blob_delete_failed',
        httpStatusClass: 'error',
        progress,
      };
    }

    try {
      const result = await db.delete(api_request_log_2).where(
        and(
          eq(api_request_log_2.kilo_user_id, userId),
          inArray(
            api_request_log_2.id,
            rows.map(row => row.id)
          )
        )
      );
      progress = incrementProcessed(progress, result.rowCount ?? rows.length);
    } catch {
      return {
        kind: 'retry',
        errorCode: 'api_request_log_delete_failed',
        httpStatusClass: 'error',
        progress,
      };
    }
  }
};
