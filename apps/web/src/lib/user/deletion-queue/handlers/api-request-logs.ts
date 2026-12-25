import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { api_request_log_2 } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  apiRequestLogBlobKey,
  deleteApiRequestLogBlobs,
} from '@kilocode/web-shared/lib/r2/api-request-log';
import {
  USER_DELETION_ANONYMIZE_PAGE_TIMEOUT_MS,
  USER_DELETION_HISTORICAL_MAX_BATCH_SIZE,
} from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { getPostgresErrorCode } from '@/lib/db-errors';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import {
  continueIfLowTime,
  incrementProcessed,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';

function isRetryableDeleteError(error: unknown): boolean {
  const code = getPostgresErrorCode(error);
  return code === '57014' || code === '40001' || code === '40P01' || code === '55P03';
}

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
      .limit(USER_DELETION_HISTORICAL_MAX_BATCH_SIZE);
    if (rows.length === 0) break;

    try {
      // Delete stored bodies before metadata rows so a storage failure leaves
      // its rows to retry instead of orphaning request/response blobs.
      await deleteApiRequestLogBlobs(rows.map(apiRequestLogBlobKey));
    } catch {
      return {
        kind: 'retry',
        errorCode: 'api_request_log_blob_delete_failed',
        httpStatusClass: 'error',
        progress,
      };
    }

    const ids = rows.map(row => row.id);
    try {
      await db.transaction(async tx => {
        await tx.execute(
          sql.raw(`SET LOCAL statement_timeout = ${USER_DELETION_ANONYMIZE_PAGE_TIMEOUT_MS}`)
        );
        await tx
          .delete(api_request_log_2)
          .where(
            and(eq(api_request_log_2.kilo_user_id, userId), inArray(api_request_log_2.id, ids))
          );
      });
    } catch (error) {
      if (isRetryableDeleteError(error)) {
        return {
          kind: 'retry',
          errorCode: 'api_request_log_delete_failed',
          httpStatusClass: 'error',
          progress,
        };
      }
      throw error;
    }

    progress = incrementProcessed(progress, rows.length);
  }

  return (progress?.processed_count ?? 0) > 0
    ? { kind: 'succeeded', progress }
    : { kind: 'succeeded' };
};
