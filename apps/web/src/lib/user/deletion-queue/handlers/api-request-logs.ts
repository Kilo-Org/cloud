import { and, asc, eq, inArray } from 'drizzle-orm';
import { api_request_log_2 } from '@kilocode/db/schema';
import { deleteRequestLoggingOptInsForAccount } from '@kilocode/web-shared/lib/ai-gateway/request-logging-opt-ins';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  ApiRequestLogConfigurationError,
  apiRequestLogBlobKey,
  deleteApiRequestLogBlobs,
} from '@kilocode/web-shared/lib/r2/api-request-log';
import {
  isStsSecretReadFailure,
  stsSecretReadFailureReason,
} from '@kilocode/web-shared/lib/sts-secret-read-failure';
import { USER_DELETION_RESOURCE_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import type { UserDeletionTaskProgress } from '@kilocode/db/schema-types';
import type { DeletionHandlerOutcome } from '@/lib/user/deletion-queue/deletion-types';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import {
  continueIfLowTime,
  incrementProcessed,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';

const TRANSIENT_SECRET_READ_REASONS: ReadonlySet<string> = new Set([
  'unavailable',
  'transport',
  'load',
]);

function classifyStorageFailure(
  error: unknown,
  progress: UserDeletionTaskProgress | undefined
): DeletionHandlerOutcome {
  if (
    error instanceof ApiRequestLogConfigurationError ||
    (error instanceof Error &&
      /environment variable is required|not configured/i.test(error.message))
  ) {
    return { kind: 'needs_attention', errorCode: 'configuration_missing', progress };
  }
  if (isStsSecretReadFailure(error)) {
    const reason = stsSecretReadFailureReason(error);
    if (TRANSIENT_SECRET_READ_REASONS.has(reason)) {
      return {
        kind: 'retry',
        errorCode: 'secret_read_failed',
        httpStatusClass: 'error',
        progress,
      };
    }
    if (
      reason === 'config' ||
      reason === 'missing' ||
      reason === 'not_granted' ||
      reason === 'denied'
    ) {
      return { kind: 'needs_attention', errorCode: 'configuration_missing', progress };
    }
  }
  return {
    kind: 'retry',
    errorCode: 'api_request_log_storage_failed',
    httpStatusClass: 'error',
    progress,
  };
}

export const handleApiRequestLogs: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  let progress = step.progress_json;
  let didWork = (progress.processed_count ?? 0) > 0;

  const initialStop = continueIfLowTime(context, progress);
  if (initialStop) return initialStop;

  let removedOptIns = 0;
  try {
    removedOptIns = await deleteRequestLoggingOptInsForAccount(userId);
  } catch {
    return {
      kind: 'retry',
      errorCode: 'api_request_log_database_failed',
      httpStatusClass: 'error',
      progress,
    };
  }

  for (;;) {
    const stop = continueIfLowTime(context, progress);
    if (stop) return stop;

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
        errorCode: 'api_request_log_database_failed',
        httpStatusClass: 'error',
        progress,
      };
    }

    if (rows.length === 0) break;

    try {
      // Delete bodies before rows so a storage failure leaves the rows in place
      // and a later attempt removes the objects instead of orphaning them.
      await deleteApiRequestLogBlobs(rows.map(apiRequestLogBlobKey));
    } catch (error) {
      return classifyStorageFailure(error, progress);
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
      const deleted = result.rowCount ?? rows.length;
      progress = incrementProcessed(progress, deleted);
      didWork = didWork || deleted > 0;
    } catch {
      return {
        kind: 'retry',
        errorCode: 'api_request_log_database_failed',
        httpStatusClass: 'error',
        progress,
      };
    }

    if (rows.length < USER_DELETION_RESOURCE_BATCH_SIZE) break;
  }

  if (!didWork && removedOptIns === 0) return { kind: 'not_applicable' };
  return { kind: 'succeeded', progress };
};
