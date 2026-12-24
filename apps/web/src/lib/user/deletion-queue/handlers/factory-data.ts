import {
  isStsSecretReadFailure,
  stsSecretReadFailureReason,
} from '@kilocode/web-shared/lib/sts-secret-read-failure';
import type { UserDeletionTaskProgress } from '@kilocode/db/schema-types';
import { USER_DELETION_RESOURCE_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import type { DeletionHandlerOutcome } from '@/lib/user/deletion-queue/deletion-types';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import {
  continueIfLowTime,
  incrementProcessed,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import {
  deleteKFactoryUserRecords,
  deleteKFactoryVersionRow,
  hasKFactoryUserData,
  listKFactoryVersionRows,
  type KFactoryVersionRow,
} from '@/lib/kfactory/delete-user-data';
import { kfactoryEnabled, withKFactoryDatabase } from '@/lib/kfactory/runtime';

const TRANSIENT_SECRET_READ_REASONS: ReadonlySet<string> = new Set([
  'unavailable',
  'transport',
  'load',
]);

function isPgError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if (isStsSecretReadFailure(error)) return false;
  const candidate = error as { code?: unknown };
  return typeof candidate.code === 'string';
}

function classifyFactoryDatabaseError(
  error: unknown,
  progress: UserDeletionTaskProgress | undefined
): DeletionHandlerOutcome {
  if (error instanceof Error && /KFactory requires a PostgreSQL connection/.test(error.message)) {
    return { kind: 'needs_attention', errorCode: 'configuration_missing', progress };
  }
  if (isPgError(error)) {
    return {
      kind: 'retry',
      errorCode: 'factory_database_failed',
      httpStatusClass: 'error',
      progress,
    };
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
    errorCode: 'factory_database_failed',
    httpStatusClass: 'error',
    progress,
  };
}

function classifyBlobStoreInitError(
  error: unknown,
  progress: UserDeletionTaskProgress | undefined
): DeletionHandlerOutcome {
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
  if (error instanceof Error && /requires|store ID|OIDC|not configured/i.test(error.message)) {
    return { kind: 'needs_attention', errorCode: 'configuration_missing', progress };
  }
  return {
    kind: 'retry',
    errorCode: 'factory_blob_failed',
    httpStatusClass: 'error',
    progress,
  };
}

export const handleFactoryData: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  let progress = step.progress_json;
  const stop = continueIfLowTime(context, progress);
  if (stop) return stop;
  if (!kfactoryEnabled()) return { kind: 'not_applicable' };

  try {
    return await withKFactoryDatabase(async db => {
      if (!(await hasKFactoryUserData(db, userId))) {
        return (progress.processed_count ?? 0) > 0
          ? { kind: 'succeeded' as const, progress }
          : { kind: 'not_applicable' as const };
      }

      const reserve = continueIfLowTime(context, progress);
      if (reserve) return reserve;

      let store: KFactoryBlobStore;
      try {
        store = await kfactoryBlobStore();
      } catch (error) {
        return classifyBlobStoreInitError(error, progress);
      }

      let deletedRecords: number;
      try {
        deletedRecords = await deleteKFactoryUserRecords(db, userId);
      } catch (error) {
        return classifyFactoryDatabaseError(error, progress);
      }
      if (deletedRecords > 0) progress = incrementProcessed(progress, deletedRecords);
      let didWork = deletedRecords > 0 || (progress.processed_count ?? 0) > 0;

      for (;;) {
        let batch: KFactoryVersionRow[];
        try {
          batch = await listKFactoryVersionRows(db, userId, USER_DELETION_RESOURCE_BATCH_SIZE);
        } catch (error) {
          return classifyFactoryDatabaseError(error, progress);
        }
        if (batch.length === 0) break;

        for (const row of batch) {
          const rowStop = continueIfLowTime(context, progress);
          if (rowStop) return rowStop;
          try {
            await store.delete(row.objectKey);
          } catch {
            return {
              kind: 'retry' as const,
              errorCode: 'factory_delete_failed',
              httpStatusClass: 'error',
              progress,
            };
          }
          try {
            await deleteKFactoryVersionRow(db, userId, row);
          } catch (error) {
            return classifyFactoryDatabaseError(error, progress);
          }
          progress = incrementProcessed(progress, 1);
          didWork = true;
        }
      }

      return didWork
        ? { kind: 'succeeded' as const, progress }
        : { kind: 'not_applicable' as const };
    });
  } catch (error) {
    return classifyFactoryDatabaseError(error, progress);
  }
};
