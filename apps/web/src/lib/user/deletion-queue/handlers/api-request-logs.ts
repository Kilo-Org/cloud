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
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';

const API_REQUEST_LOG_DELETE_BATCH_SIZE = 250;

export const handleApiRequestLogs: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  const startedEmpty = (step.progress_json.processed_count ?? 0) === 0;
  let progress = step.progress_json;
  let deletedTotal = 0;

  for (;;) {
    const stop = continueIfLowTime(context, progress);
    if (stop) return stop;

    let deletedCount: number;
    let selectedIds: string[] = [];
    try {
      const rows = await db
        .select({ id: api_request_log_2.id, created_at: api_request_log_2.created_at })
        .from(api_request_log_2)
        .where(eq(api_request_log_2.kilo_user_id, userId))
        .orderBy(asc(api_request_log_2.created_at), asc(api_request_log_2.id))
        .limit(API_REQUEST_LOG_DELETE_BATCH_SIZE);
      if (rows.length === 0) break;
      selectedIds = rows.map(row => row.id);

      // Delete bodies before rows so a storage failure retries the selected
      // rows instead of orphaning objects. Keep external storage calls outside
      // the database transaction so slow storage cannot hold it open.
      await deleteApiRequestLogBlobs(rows.map(apiRequestLogBlobKey));

      const deleted = await db.transaction(tx =>
        tx
          .delete(api_request_log_2)
          .where(
            and(
              eq(api_request_log_2.kilo_user_id, userId),
              inArray(api_request_log_2.id, selectedIds)
            )
          )
      );
      deletedCount = deleted.rowCount ?? 0;
    } catch {
      return {
        kind: 'retry',
        errorCode: 'api_request_logs_delete_failed',
        httpStatusClass: 'error',
        progress,
      };
    }

    if (deletedCount === 0) {
      let selectedRowsRemain: boolean;
      try {
        const stillPresent = await db
          .select({ id: api_request_log_2.id })
          .from(api_request_log_2)
          .where(
            and(
              eq(api_request_log_2.kilo_user_id, userId),
              inArray(api_request_log_2.id, selectedIds)
            )
          )
          .limit(1);
        selectedRowsRemain = stillPresent.length > 0;
      } catch {
        return {
          kind: 'retry',
          errorCode: 'api_request_logs_delete_failed',
          httpStatusClass: 'error',
          progress,
        };
      }
      if (selectedRowsRemain) {
        return {
          kind: 'retry',
          errorCode: 'api_request_logs_delete_failed',
          httpStatusClass: 'error',
          progress,
        };
      }
      // The selected rows disappeared concurrently (for example, expired by a
      // retention job). Re-query so remaining newer rows and blobs are drained.
      continue;
    }
    deletedTotal += deletedCount;
    progress = incrementProcessed(progress, deletedCount);
  }

  if (deletedTotal === 0 && startedEmpty) return { kind: 'not_applicable' };
  return { kind: 'succeeded', progress };
};
