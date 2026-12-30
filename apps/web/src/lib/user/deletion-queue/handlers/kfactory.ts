import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { isConfirmedVercelProduction } from '@kilocode/web-shared/lib/sts-deployment';
import { stsSecretReadFailureReason } from '@kilocode/web-shared/lib/sts-secret-read-failure';
import {
  USER_DELETION_PROVIDER_TIMEOUT_MS,
  USER_DELETION_RESOURCE_BATCH_SIZE,
} from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { kfactorySafeErrorFields, openKFactoryDatabase } from '@/lib/kfactory/database';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import {
  countKFactoryOwnerBlobRows,
  decodeKFactoryErasureCursor,
  encodeKFactoryErasureCursor,
  eraseKFactoryOwnerData,
  isKFactoryBlobMissingError,
  listKFactoryOwnerBlobBatch,
} from '@/lib/kfactory/erasure';
import { kfactoryPersonalOwnerId } from '@/lib/kfactory/workspace';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import {
  continueIfLowTime,
  incrementProcessed,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';
import type { UserDeletionTaskProgress } from '@kilocode/db/schema-types';
import type { DeletionHandlerOutcome } from '@/lib/user/deletion-queue/deletion-types';

const TRANSIENT_SECRET_READ_REASONS: ReadonlySet<string> = new Set([
  'unavailable',
  'transport',
  'load',
]);

function kfactoryErasureConfigRequired(): boolean {
  const production =
    (process.env.VERCEL !== '1' && process.env.NODE_ENV === 'production') ||
    isConfirmedVercelProduction(process.env);
  return (
    production ||
    Boolean(process.env.FACTORY_BLOB_STORE_ID?.trim()) ||
    'FACTORY_DATABASE_URL' in process.env
  );
}

function missingConfigOutcome(progress: UserDeletionTaskProgress): DeletionHandlerOutcome {
  if (kfactoryErasureConfigRequired() || (progress.processed_count ?? 0) > 0) {
    return { kind: 'needs_attention', errorCode: 'configuration_missing', progress };
  }
  return { kind: 'not_applicable' };
}

async function readFactoryConnectionString(
  progress: UserDeletionTaskProgress
): Promise<string | DeletionHandlerOutcome> {
  try {
    const raw = (await readServerSecret('FACTORY_DATABASE_URL')).trim();
    return raw || missingConfigOutcome(progress);
  } catch (error) {
    if (TRANSIENT_SECRET_READ_REASONS.has(stsSecretReadFailureReason(error))) {
      return {
        kind: 'retry',
        errorCode: 'secret_read_failed',
        httpStatusClass: 'error',
        progress,
      };
    }
    return missingConfigOutcome(progress);
  }
}

function withoutCursor(progress: UserDeletionTaskProgress): UserDeletionTaskProgress {
  const next = { ...progress };
  delete next.cursor;
  return next;
}

export const handleKfactoryData: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };
  const ownerIds = [kfactoryPersonalOwnerId(userId), userId] as const;

  let progress = step.progress_json;
  const stop = continueIfLowTime(context, progress);
  if (stop) return stop;

  const connectionString = await readFactoryConnectionString(progress);
  if (typeof connectionString !== 'string') return connectionString;

  let opened: ReturnType<typeof openKFactoryDatabase>;
  try {
    opened = openKFactoryDatabase(connectionString, {
      connectionTimeoutMillis: USER_DELETION_PROVIDER_TIMEOUT_MS,
    });
  } catch {
    return { kind: 'needs_attention', errorCode: 'configuration_missing', progress };
  }
  const { db, pool } = opened;

  try {
    const resumedOwnerIndex = progress.page_offset === 1 ? 1 : 0;
    const carriedDeleted = resumedOwnerIndex > 0 ? (progress.scanned_count ?? 0) : 0;
    let cursor = decodeKFactoryErasureCursor(progress.cursor);
    if (progress.cursor && !cursor) {
      progress = { ...withoutCursor(progress), processed_count: 0 };
    }

    let store: KFactoryBlobStore | null = null;

    while (resumedOwnerIndex === 0) {
      const reserve = continueIfLowTime(context, progress);
      if (reserve) return reserve;

      let batch: Awaited<ReturnType<typeof listKFactoryOwnerBlobBatch>>;
      try {
        batch = await listKFactoryOwnerBlobBatch(
          db,
          ownerIds,
          cursor,
          USER_DELETION_RESOURCE_BATCH_SIZE
        );
      } catch (error) {
        console.warn('KFactory erasure failed', {
          phase: 'list_blobs',
          ...kfactorySafeErrorFields(error),
        });
        return {
          kind: 'retry',
          errorCode: 'kfactory_erasure_failed',
          httpStatusClass: 'error',
          progress,
        };
      }
      if (batch.rows.length === 0) break;

      if (!store) {
        try {
          store = await kfactoryBlobStore();
        } catch {
          return { kind: 'needs_attention', errorCode: 'configuration_missing', progress };
        }
      }

      for (const row of batch.rows) {
        const betweenRows = continueIfLowTime(context, progress);
        if (betweenRows) return betweenRows;
        try {
          await store.delete(row.objectKey);
        } catch (error) {
          if (isKFactoryBlobMissingError(error)) continue;
          return {
            kind: 'retry',
            errorCode: 'blob_delete_failed',
            httpStatusClass: 'error',
            progress,
          };
        }
      }

      progress = incrementProcessed(progress, batch.rows.length);
      const lastRow = batch.rows[batch.rows.length - 1];
      const nextCursor =
        batch.lastCursor ??
        (lastRow
          ? { kind: lastRow.kind, createdAt: lastRow.createdAt, id: lastRow.id }
          : undefined);
      if (nextCursor) {
        cursor = nextCursor;
        progress = { ...progress, cursor: encodeKFactoryErasureCursor(nextCursor) };
      }

      const afterBatch = continueIfLowTime(context, progress);
      if (afterBatch) return afterBatch;
    }

    if (resumedOwnerIndex === 0) {
      let remaining: number;
      try {
        remaining = await countKFactoryOwnerBlobRows(db, ownerIds);
      } catch (error) {
        console.warn('KFactory erasure failed', {
          phase: 'count_blobs',
          ...kfactorySafeErrorFields(error),
        });
        return {
          kind: 'retry',
          errorCode: 'kfactory_erasure_failed',
          httpStatusClass: 'error',
          progress,
        };
      }

      const processedCount = progress.processed_count ?? 0;
      if (remaining !== processedCount && !(remaining === 0 && processedCount > 0)) {
        return {
          kind: 'continue',
          progress: { ...withoutCursor(progress), processed_count: 0 },
        };
      }

      const beforeErase = continueIfLowTime(context, progress);
      if (beforeErase) return beforeErase;
    }

    let deletedCount = 0;
    try {
      for (let ownerIndex = resumedOwnerIndex; ownerIndex < ownerIds.length; ownerIndex++) {
        const betweenOwnersProgress =
          ownerIndex === 0
            ? progress
            : {
                ...withoutCursor(progress),
                page_offset: 1,
                scanned_count: carriedDeleted + deletedCount,
              };
        const betweenOwners = continueIfLowTime(context, betweenOwnersProgress);
        if (betweenOwners) return betweenOwners;
        deletedCount += await eraseKFactoryOwnerData(db, ownerIds[ownerIndex]);
      }
    } catch (error) {
      console.warn('KFactory erasure failed', {
        phase: 'erase_owner_data',
        ...kfactorySafeErrorFields(error),
      });
      return {
        kind: 'retry',
        errorCode: 'kfactory_erasure_failed',
        httpStatusClass: 'error',
        progress,
      };
    }

    const finalizedProgress = { ...progress };
    delete finalizedProgress.page_offset;
    delete finalizedProgress.scanned_count;
    const totalDeleted = carriedDeleted + deletedCount;
    if ((finalizedProgress.processed_count ?? 0) === 0) {
      if (totalDeleted === 0) return { kind: 'not_applicable' };
      return { kind: 'succeeded', progress: incrementProcessed(finalizedProgress, totalDeleted) };
    }
    return { kind: 'succeeded', progress: finalizedProgress };
  } finally {
    try {
      await pool.end();
    } catch {
      // Pool teardown failures do not change the handler outcome.
    }
  }
};
