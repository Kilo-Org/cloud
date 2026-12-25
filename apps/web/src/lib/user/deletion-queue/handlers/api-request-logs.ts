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

type RetryOutcome = { kind: 'retry'; errorCode: string; httpStatusClass: 'error' };

function withProgress(
  outcome: RetryOutcome,
  progress: UserDeletionTaskProgress
): RetryOutcome & { progress?: UserDeletionTaskProgress } {
  return progress.processed_count ? { ...outcome, progress } : outcome;
}

export const handleApiRequestLogs: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  let progress = step.progress_json;

  for (;;) {
    const stop = continueIfLowTime(context, progress);
    if (stop) return stop;

    let batch: { selected: number; deleted: number };
    try {
      batch = await db.transaction(async tx => {
        const rows = await tx
          .select({
            id: api_request_log_2.id,
            created_at: api_request_log_2.created_at,
          })
          .from(api_request_log_2)
          .where(eq(api_request_log_2.kilo_user_id, userId))
          .orderBy(asc(api_request_log_2.created_at), asc(api_request_log_2.id))
          .limit(USER_DELETION_RESOURCE_BATCH_SIZE)
          .for('update');

        if (rows.length === 0) return { selected: 0, deleted: 0 };

        // Delete bodies before rows so a storage failure rolls the transaction
        // back and the next run retries instead of orphaning objects.
        await deleteApiRequestLogBlobs(rows.map(apiRequestLogBlobKey));
        const deleted = await tx.delete(api_request_log_2).where(
          and(
            eq(api_request_log_2.kilo_user_id, userId),
            inArray(
              api_request_log_2.id,
              rows.map(row => row.id)
            )
          )
        );
        return { selected: rows.length, deleted: deleted.rowCount ?? rows.length };
      });
    } catch {
      return withProgress(
        {
          kind: 'retry',
          errorCode: 'api_request_log_erasure_failed',
          httpStatusClass: 'error',
        },
        progress
      );
    }

    if (batch.selected === 0) {
      return progress.processed_count
        ? { kind: 'succeeded', progress }
        : { kind: 'not_applicable' };
    }

    progress = incrementProcessed(progress, batch.deleted);
    if (batch.selected < USER_DELETION_RESOURCE_BATCH_SIZE) {
      return { kind: 'succeeded', progress };
    }
  }
};
