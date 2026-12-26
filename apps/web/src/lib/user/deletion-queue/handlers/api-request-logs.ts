import { and, asc, eq, inArray } from 'drizzle-orm';
import { api_request_log_2 } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  apiRequestLogBlobKey,
  deleteApiRequestLogBlobs,
} from '@kilocode/web-shared/lib/r2/api-request-log';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import {
  continueIfLowTime,
  incrementProcessed,
  providerAbortSignal,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';

const API_REQUEST_LOG_DELETE_BATCH_SIZE = 100;

export const handleApiRequestLogs: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;

  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  let progress = step.progress_json;
  const stop = continueIfLowTime(context, progress);
  if (stop) return stop;

  try {
    while (true) {
      const batchStop = continueIfLowTime(context, progress);
      if (batchStop) return batchStop;

      const rows = await db
        .select({ id: api_request_log_2.id, created_at: api_request_log_2.created_at })
        .from(api_request_log_2)
        .where(eq(api_request_log_2.kilo_user_id, userId))
        .orderBy(asc(api_request_log_2.created_at), asc(api_request_log_2.id))
        .limit(API_REQUEST_LOG_DELETE_BATCH_SIZE);
      if (rows.length === 0) break;

      // Blob deletion runs outside a database transaction so lock time is not
      // held across R2 I/O. A missing object is treated as success on retry.
      const signal = providerAbortSignal(context);
      await deleteApiRequestLogBlobs(rows.map(apiRequestLogBlobKey), { signal });

      if (signal.aborted) return { kind: 'continue', progress };
      const afterBlobs = continueIfLowTime(context, progress);
      if (afterBlobs) return afterBlobs;

      const ids = rows.map(row => row.id);
      const result = await db
        .delete(api_request_log_2)
        .where(and(eq(api_request_log_2.kilo_user_id, userId), inArray(api_request_log_2.id, ids)));
      const deletedCount = result.rowCount ?? 0;
      if (deletedCount > 0) progress = incrementProcessed(progress, deletedCount);
    }

    if ((progress?.processed_count ?? 0) === 0) return { kind: 'not_applicable' };
    return { kind: 'succeeded', progress };
  } catch {
    return {
      kind: 'retry',
      errorCode: 'api_request_logs_cleanup_failed',
      httpStatusClass: 'error',
      progress,
    };
  }
};
