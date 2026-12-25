import { and, asc, eq, inArray } from 'drizzle-orm';
import { ai_gateway_request_logging_opt_ins, api_request_log_2 } from '@kilocode/db/schema';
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

function isUserAccountOptIn(entry: unknown, userId: string): boolean {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false;
  const candidate = entry as { target_type?: unknown; target_id?: unknown };
  return candidate.target_type === 'account' && candidate.target_id === userId;
}

async function removeUserRequestLoggingOptIns(userId: string): Promise<number> {
  return db.transaction(async tx => {
    const [row] = await tx
      .select({ optIns: ai_gateway_request_logging_opt_ins.opt_ins })
      .from(ai_gateway_request_logging_opt_ins)
      .where(eq(ai_gateway_request_logging_opt_ins.id, 1))
      .for('update');
    if (!row || !Array.isArray(row.optIns)) return 0;
    const remaining = row.optIns.filter(entry => !isUserAccountOptIn(entry, userId));
    if (remaining.length === row.optIns.length) return 0;
    await tx
      .update(ai_gateway_request_logging_opt_ins)
      .set({ opt_ins: remaining })
      .where(eq(ai_gateway_request_logging_opt_ins.id, 1));
    return row.optIns.length - remaining.length;
  });
}

export const handleApiRequestLog: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  const stop = continueIfLowTime(context, step.progress_json);
  if (stop) return stop;

  let progress = step.progress_json;
  let optInCleanupFailed = false;
  try {
    const removedOptIns = await removeUserRequestLoggingOptIns(userId);
    if (removedOptIns > 0) {
      progress = incrementProcessed(progress, removedOptIns);
    }
  } catch {
    optInCleanupFailed = true;
  }
  for (;;) {
    const lowTime = continueIfLowTime(context, progress);
    if (lowTime) return lowTime;

    let rows: Array<{ id: string; created_at: string }>;
    try {
      rows = await db
        .select({ id: api_request_log_2.id, created_at: api_request_log_2.created_at })
        .from(api_request_log_2)
        .where(eq(api_request_log_2.kilo_user_id, userId))
        .orderBy(asc(api_request_log_2.created_at), asc(api_request_log_2.id))
        .limit(USER_DELETION_RESOURCE_BATCH_SIZE);
    } catch {
      return {
        kind: 'retry',
        errorCode: 'api_request_log_query_failed',
        httpStatusClass: 'error',
        progress,
      };
    }

    if (rows.length === 0) break;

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
      await db.delete(api_request_log_2).where(
        and(
          eq(api_request_log_2.kilo_user_id, userId),
          inArray(
            api_request_log_2.id,
            rows.map(row => row.id)
          )
        )
      );
    } catch {
      return {
        kind: 'retry',
        errorCode: 'api_request_log_delete_failed',
        httpStatusClass: 'error',
        progress,
      };
    }

    progress = incrementProcessed(progress, rows.length);
  }

  if (optInCleanupFailed) {
    return {
      kind: 'retry',
      errorCode: 'api_request_log_opt_in_cleanup_failed',
      httpStatusClass: 'error',
      progress,
    };
  }

  return (progress.processed_count ?? 0) > 0
    ? { kind: 'succeeded', progress }
    : { kind: 'not_applicable' };
};
