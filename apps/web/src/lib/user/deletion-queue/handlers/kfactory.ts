import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { isConfirmedVercelProduction } from '@kilocode/web-shared/lib/sts-deployment';
import { stsSecretReadFailureReason } from '@kilocode/web-shared/lib/sts-secret-read-failure';
import { USER_DELETION_RESOURCE_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { openKFactoryDatabase } from '@/lib/kfactory/database';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import {
  countKFactoryOwnerBlobRows,
  decodeKFactoryErasureCursor,
  encodeKFactoryErasureCursor,
  eraseKFactoryOwnerData,
  listKFactoryOwnerBlobBatch,
} from '@/lib/kfactory/erasure';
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
    process.env.FACTORY_ENABLED === 'true' ||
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

function isMissingBlobError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = 'name' in error && typeof error.name === 'string' ? error.name : '';
  const code = 'code' in error && typeof error.code === 'string' ? error.code : '';
  let status: number | undefined;
  if ('status' in error && typeof error.status === 'number') status = error.status;
  else if ('statusCode' in error && typeof error.statusCode === 'number') status = error.statusCode;
  return (
    status === 404 ||
    name === 'NotFound' ||
    name === 'NoSuchKey' ||
    name === 'BlobNotFoundError' ||
    code === 'NotFound' ||
    code === 'NoSuchKey' ||
    code === 'BlobNotFoundError'
  );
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

  let progress = step.progress_json;
  const stop = continueIfLowTime(context, progress);
  if (stop) return stop;

  const connectionString = await readFactoryConnectionString(progress);
  if (typeof connectionString !== 'string') return connectionString;

  let opened: ReturnType<typeof openKFactoryDatabase>;
  try {
    opened = openKFactoryDatabase(connectionString);
  } catch {
    return { kind: 'needs_attention', errorCode: 'configuration_missing', progress };
  }
  const { db, pool } = opened;

  try {
    let cursor = decodeKFactoryErasureCursor(progress.cursor);
    if (progress.cursor && !cursor) {
      progress = { ...withoutCursor(progress), processed_count: 0 };
    }

    let store: KFactoryBlobStore | null = null;

    while (true) {
      const reserve = continueIfLowTime(context, progress);
      if (reserve) return reserve;

      let batch: Awaited<ReturnType<typeof listKFactoryOwnerBlobBatch>>;
      try {
        batch = await listKFactoryOwnerBlobBatch(
          db,
          userId,
          cursor,
          USER_DELETION_RESOURCE_BATCH_SIZE
        );
      } catch {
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
          if (isMissingBlobError(error)) continue;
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

    let remaining: number;
    try {
      remaining = await countKFactoryOwnerBlobRows(db, userId);
    } catch {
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

    let deletedCount = 0;
    try {
      deletedCount = await eraseKFactoryOwnerData(db, userId);
    } catch {
      return {
        kind: 'retry',
        errorCode: 'kfactory_erasure_failed',
        httpStatusClass: 'error',
        progress,
      };
    }

    if ((progress.processed_count ?? 0) === 0) {
      if (deletedCount === 0) return { kind: 'not_applicable' };
      progress = incrementProcessed(progress, deletedCount);
    }
    return { kind: 'succeeded', progress };
  } finally {
    try {
      await pool.end();
    } catch {
      // Pool teardown failures do not change the handler outcome.
    }
  }
};
