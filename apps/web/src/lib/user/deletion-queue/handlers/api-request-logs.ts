import { asc, eq, inArray, sql } from 'drizzle-orm';
import { api_request_log_2 } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  apiRequestLogBlobKey,
  deleteApiRequestLogBlobs,
} from '@kilocode/web-shared/lib/r2/api-request-log';
import { USER_DELETION_RESOURCE_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { getPostgresErrorCode } from '@/lib/db-errors';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import type { DeletionHandler } from '@/lib/user/deletion-queue/handlers/common';
import { continueIfLowTime, incrementProcessed } from '@/lib/user/deletion-queue/handlers/common';

const RETRYABLE_SQLSTATES = new Set(['57014', '55P03', '40001', '40P01']);
const BLOB_DELETE_FAILED = Symbol('api_request_log_blob_delete_failed');

export const handleApiRequestLogs: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  let progress = step.progress_json;
  const startedEmpty = (progress.processed_count ?? 0) === 0;

  while (true) {
    const stop = continueIfLowTime(context, progress);
    if (stop) return stop;

    let selected = 0;
    let deleted = 0;
    try {
      const result = await db.transaction(async tx => {
        await tx.execute(
          sql.raw("SET LOCAL statement_timeout = '8000'; SET LOCAL lock_timeout = '5000'")
        );
        const rows = await tx
          .select({ id: api_request_log_2.id, created_at: api_request_log_2.created_at })
          .from(api_request_log_2)
          .where(eq(api_request_log_2.kilo_user_id, userId))
          .orderBy(asc(api_request_log_2.created_at), asc(api_request_log_2.id))
          .limit(USER_DELETION_RESOURCE_BATCH_SIZE);
        if (rows.length === 0) return { selected: 0, deleted: 0 };

        try {
          // Delete bodies before rows so a storage failure rolls the batch back
          // and a later attempt retries instead of orphaning objects.
          await deleteApiRequestLogBlobs(rows.map(apiRequestLogBlobKey));
        } catch {
          throw BLOB_DELETE_FAILED;
        }

        const ids = rows.map(row => row.id);
        const deleteResult = await tx
          .delete(api_request_log_2)
          .where(inArray(api_request_log_2.id, ids));
        return { selected: rows.length, deleted: deleteResult.rowCount ?? ids.length };
      });
      selected = result.selected;
      deleted = result.deleted;
    } catch (error) {
      if (error === BLOB_DELETE_FAILED) {
        return {
          kind: 'retry',
          errorCode: 'api_request_logs_blob_delete_failed',
          httpStatusClass: 'error',
          progress,
        };
      }
      const code = getPostgresErrorCode(error);
      if (code && RETRYABLE_SQLSTATES.has(code)) {
        return {
          kind: 'retry',
          errorCode: 'api_request_logs_db_retry',
          httpStatusClass: 'error',
          progress,
        };
      }
      throw error;
    }

    if (selected === 0) break;
    progress = incrementProcessed(progress, deleted);
    if (selected < USER_DELETION_RESOURCE_BATCH_SIZE) break;
  }

  if (startedEmpty && (progress.processed_count ?? 0) === 0) {
    return { kind: 'not_applicable' };
  }
  return { kind: 'succeeded', progress };
};
