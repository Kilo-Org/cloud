import { and, asc, eq, inArray, sql } from 'drizzle-orm';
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
import {
  continueIfLowTime,
  incrementProcessed,
  providerAbortSignal,
} from '@/lib/user/deletion-queue/handlers/common';

const RETRYABLE_SQLSTATES = new Set(['57014', '55P03', '40001', '40P01']);
const BATCH_TIMEOUT_SQL = sql.raw(
  "SET LOCAL statement_timeout = '8000'; SET LOCAL lock_timeout = '5000'"
);

type LogRow = { id: string; created_at: string };

async function selectBatch(userId: string): Promise<LogRow[]> {
  return db.transaction(async tx => {
    await tx.execute(BATCH_TIMEOUT_SQL);
    return tx
      .select({ id: api_request_log_2.id, created_at: api_request_log_2.created_at })
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, userId))
      .orderBy(asc(api_request_log_2.created_at), asc(api_request_log_2.id))
      .limit(USER_DELETION_RESOURCE_BATCH_SIZE);
  });
}

async function deleteRows(userId: string, ids: string[]): Promise<number> {
  return db.transaction(async tx => {
    await tx.execute(BATCH_TIMEOUT_SQL);
    const result = await tx
      .delete(api_request_log_2)
      .where(and(inArray(api_request_log_2.id, ids), eq(api_request_log_2.kilo_user_id, userId)));
    return result.rowCount ?? ids.length;
  });
}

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

    let rows: LogRow[];
    try {
      rows = await selectBatch(userId);
    } catch (error) {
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
    if (rows.length === 0) break;

    try {
      // Blob deletion is idempotent and runs outside the database transaction so a
      // stalled object store cannot hold a primary connection past the handler deadline.
      await deleteApiRequestLogBlobs(rows.map(apiRequestLogBlobKey), {
        signal: providerAbortSignal(context),
      });
    } catch {
      return {
        kind: 'retry',
        errorCode: 'api_request_logs_blob_delete_failed',
        httpStatusClass: 'error',
        progress,
      };
    }

    const afterBlobs = continueIfLowTime(context, progress);
    if (afterBlobs) return afterBlobs;

    let deleted: number;
    try {
      deleted = await deleteRows(
        userId,
        rows.map(row => row.id)
      );
    } catch (error) {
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

    progress = incrementProcessed(progress, deleted);
    if (rows.length < USER_DELETION_RESOURCE_BATCH_SIZE) break;
  }

  if (startedEmpty && (progress.processed_count ?? 0) === 0) {
    return { kind: 'not_applicable' };
  }
  return { kind: 'succeeded', progress };
};
