import { and, asc, eq, inArray } from 'drizzle-orm';
import { api_request_log_2 } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  apiRequestLogBlobKey,
  deleteApiRequestLogBlobs,
} from '@kilocode/web-shared/lib/r2/api-request-log';
import { sanitizedErrorDiagnostics } from '@kilocode/web-shared/lib/r2/error-diagnostics';
import { USER_DELETION_RESOURCE_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import {
  continueIfLowTime,
  incrementProcessed,
  providerAbortSignal,
  secretReadFailureOutcome,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';
import type { DeletionHandlerOutcome } from '@/lib/user/deletion-queue/deletion-types';
import type { UserDeletionTaskProgress } from '@kilocode/db/schema-types';

const PERMANENT_BLOB_CONFIG_ERROR_CODES: ReadonlySet<string> = new Set([
  'AccessDenied',
  'NoSuchBucket',
  'InvalidAccessKeyId',
  'SignatureDoesNotMatch',
  'AuthorizationHeaderMalformed',
  'InvalidBucketName',
  'AccountProblem',
  'AllAccessDisabled',
  'UnauthorizedException',
  'PermanentRedirect',
]);

const PERMANENT_BLOB_CONFIG_HTTP_STATUSES: ReadonlySet<number> = new Set([401, 403, 405, 411]);

function isMissingEnvironmentError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('environment variable is required');
}

function isPermanentBlobConfigurationError(error: unknown): boolean {
  const diagnostics = sanitizedErrorDiagnostics(error);
  if (
    (diagnostics.errorCode !== undefined &&
      PERMANENT_BLOB_CONFIG_ERROR_CODES.has(diagnostics.errorCode)) ||
    PERMANENT_BLOB_CONFIG_ERROR_CODES.has(diagnostics.errorType)
  ) {
    return true;
  }
  const status = diagnostics.httpStatusCode;
  return status !== undefined && PERMANENT_BLOB_CONFIG_HTTP_STATUSES.has(status);
}

function blobDeleteFailure(
  error: unknown,
  progress: UserDeletionTaskProgress
): DeletionHandlerOutcome {
  const secretOutcome = secretReadFailureOutcome(error);
  if (secretOutcome) return { ...secretOutcome, progress };
  if (isMissingEnvironmentError(error) || isPermanentBlobConfigurationError(error)) {
    return { kind: 'needs_attention', errorCode: 'configuration_missing', progress };
  }
  return {
    kind: 'retry',
    errorCode: 'api_request_log_blob_delete_failed',
    httpStatusClass: 'error',
    progress,
  };
}

export const handleApiRequestLogs: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  const stop = continueIfLowTime(context, step.progress_json);
  if (stop) return stop;

  const rows = await db
    .select({ id: api_request_log_2.id, created_at: api_request_log_2.created_at })
    .from(api_request_log_2)
    .where(eq(api_request_log_2.kilo_user_id, userId))
    .orderBy(asc(api_request_log_2.created_at), asc(api_request_log_2.id))
    .limit(USER_DELETION_RESOURCE_BATCH_SIZE);

  const prior = step.progress_json;
  const startedEmpty = (prior.processed_count ?? 0) === 0 && (prior.scanned_count ?? 0) === 0;
  if (rows.length === 0) {
    return startedEmpty ? { kind: 'not_applicable' } : { kind: 'succeeded', progress: prior };
  }

  try {
    await deleteApiRequestLogBlobs(rows.map(apiRequestLogBlobKey), {
      signal: providerAbortSignal(context),
    });
  } catch (error) {
    return blobDeleteFailure(error, prior);
  }

  const afterBlobs = continueIfLowTime(context, prior);
  if (afterBlobs) return afterBlobs;

  const ids = rows.map(row => row.id);
  let deletedCount = ids.length;
  try {
    const result = await db
      .delete(api_request_log_2)
      .where(and(eq(api_request_log_2.kilo_user_id, userId), inArray(api_request_log_2.id, ids)));
    deletedCount = result.rowCount ?? ids.length;
  } catch {
    return {
      kind: 'retry',
      errorCode: 'api_request_log_delete_failed',
      httpStatusClass: 'error',
      progress: prior,
    };
  }

  const progress = incrementProcessed(prior, deletedCount);
  const [remaining] = await db
    .select({ id: api_request_log_2.id })
    .from(api_request_log_2)
    .where(eq(api_request_log_2.kilo_user_id, userId))
    .limit(1);
  return remaining ? { kind: 'continue', progress } : { kind: 'succeeded', progress };
};
