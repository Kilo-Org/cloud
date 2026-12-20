import { asc, eq, inArray, or } from 'drizzle-orm';
import { cliSessions, sharedCliSessions } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { sharedSessionCurrentCopyIds } from '@/lib/cli-sessions/session-copies';
import { deleteBlobs, type FileName } from '@/lib/r2/cli-sessions';
import { USER_DELETION_RESOURCE_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import {
  continueIfLowTime,
  incrementProcessed,
  providerAbortSignal,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';
import type { UserDeletionTaskProgress } from '@kilocode/db/schema-types';
import type {
  DeletionHandlerContext,
  DeletionHandlerOutcome,
} from '@/lib/user/deletion-queue/deletion-types';

const SESSION_BLOB_COLUMNS = [
  'api_conversation_history_blob_url',
  'task_metadata_blob_url',
  'ui_messages_blob_url',
  'git_state_blob_url',
] as const;

type SessionBlobColumn = (typeof SESSION_BLOB_COLUMNS)[number];
type BlobFilename = SessionBlobColumn extends `${infer Base}_blob_url` ? Base : never;

const FILENAME_BY_COLUMN = {
  api_conversation_history_blob_url: 'api_conversation_history',
  task_metadata_blob_url: 'task_metadata',
  ui_messages_blob_url: 'ui_messages',
  git_state_blob_url: 'git_state',
} as const satisfies Record<SessionBlobColumn, BlobFilename>;

type SessionRow = {
  kind: 'session';
  id: string;
  api_conversation_history_blob_url: string | null;
  task_metadata_blob_url: string | null;
  ui_messages_blob_url: string | null;
  git_state_blob_url: string | null;
};

type SharedRow = {
  kind: 'shared';
  id: string;
  api_conversation_history_blob_url: string | null;
  task_metadata_blob_url: string | null;
  ui_messages_blob_url: string | null;
  git_state_blob_url: string | null;
  pending_copy_ids: string[];
};

type BlobRow = SessionRow | SharedRow;

function blobsForRow(
  row: BlobRow
): { folderName: 'sessions' | 'shared-sessions'; filename: FileName }[] {
  const folderName = row.kind === 'session' ? 'sessions' : 'shared-sessions';
  const blobs: { folderName: 'sessions' | 'shared-sessions'; filename: FileName }[] = [];
  for (const column of SESSION_BLOB_COLUMNS) {
    if (row[column]) {
      blobs.push({ folderName, filename: FILENAME_BY_COLUMN[column] });
    }
  }
  return blobs;
}

type BlobCopyTarget = {
  id: string;
  blobs: { folderName: 'sessions' | 'shared-sessions'; filename: FileName }[];
};

function copyTargetsForRow(row: BlobRow): BlobCopyTarget[] {
  const rowBlobs = blobsForRow(row);
  if (row.kind === 'session') return [{ id: row.id, blobs: rowBlobs }];

  const currentCopyIds = sharedSessionCurrentCopyIds({
    share_id: row.id,
    api_conversation_history_blob_url: row.api_conversation_history_blob_url,
    task_metadata_blob_url: row.task_metadata_blob_url,
    ui_messages_blob_url: row.ui_messages_blob_url,
    git_state_blob_url: row.git_state_blob_url,
    pending_copy_ids: row.pending_copy_ids,
  });
  const pendingCopyIds = row.pending_copy_ids.filter(id => !currentCopyIds.includes(id));
  const allSharedBlobs = SESSION_BLOB_COLUMNS.map(
    column =>
      ({
        folderName: 'shared-sessions',
        filename: FILENAME_BY_COLUMN[column],
      }) satisfies BlobCopyTarget['blobs'][number]
  );

  return [
    ...currentCopyIds.map(id => ({ id, blobs: rowBlobs })),
    ...pendingCopyIds.map(id => ({ id, blobs: allSharedBlobs })),
  ];
}

function isMissingObjectError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = 'name' in error && typeof error.name === 'string' ? error.name : '';
  const code =
    'Code' in error && typeof error.Code === 'string'
      ? error.Code
      : '$metadata' in error &&
          typeof error.$metadata === 'object' &&
          error.$metadata &&
          'httpStatusCode' in error.$metadata &&
          error.$metadata.httpStatusCode === 404
        ? 'NotFound'
        : '';
  return (
    name === 'NotFound' ||
    name === 'NoSuchKey' ||
    name === 'NotFoundException' ||
    code === 'NotFound' ||
    code === 'NoSuchKey'
  );
}

async function loadCliV1Rows(userId: string): Promise<BlobRow[]> {
  const userCliSessionIdsQuery = db
    .select({ session_id: cliSessions.session_id })
    .from(cliSessions)
    .where(eq(cliSessions.kilo_user_id, userId));

  const shared = await db
    .select({
      id: sharedCliSessions.share_id,
      api_conversation_history_blob_url: sharedCliSessions.api_conversation_history_blob_url,
      task_metadata_blob_url: sharedCliSessions.task_metadata_blob_url,
      ui_messages_blob_url: sharedCliSessions.ui_messages_blob_url,
      git_state_blob_url: sharedCliSessions.git_state_blob_url,
      pending_copy_ids: sharedCliSessions.pending_copy_ids,
    })
    .from(sharedCliSessions)
    .where(
      or(
        eq(sharedCliSessions.kilo_user_id, userId),
        inArray(sharedCliSessions.session_id, userCliSessionIdsQuery)
      )
    )
    .limit(USER_DELETION_RESOURCE_BATCH_SIZE);

  const rows: BlobRow[] = shared.map(row => ({ kind: 'shared', ...row }));
  if (rows.length >= USER_DELETION_RESOURCE_BATCH_SIZE) return rows;

  const sessions = await db
    .select({
      id: cliSessions.session_id,
      api_conversation_history_blob_url: cliSessions.api_conversation_history_blob_url,
      task_metadata_blob_url: cliSessions.task_metadata_blob_url,
      ui_messages_blob_url: cliSessions.ui_messages_blob_url,
      git_state_blob_url: cliSessions.git_state_blob_url,
    })
    .from(cliSessions)
    .where(eq(cliSessions.kilo_user_id, userId))
    .limit(USER_DELETION_RESOURCE_BATCH_SIZE - rows.length);

  for (const row of sessions) {
    rows.push({ kind: 'session', ...row });
  }
  return rows;
}

const SHARED_ROW_CLEANUP_ATTEMPTS = 3;

function blobKey(targetId: string, blob: BlobCopyTarget['blobs'][number]): string {
  return `${targetId}:${blob.folderName}/${blob.filename}`;
}

async function deleteBlobTargets(
  targets: BlobCopyTarget[],
  context: DeletionHandlerContext,
  deletedBlobs?: Set<string>
): Promise<DeletionHandlerOutcome | undefined> {
  for (const target of targets) {
    const blobs = deletedBlobs
      ? target.blobs.filter(blob => !deletedBlobs.has(blobKey(target.id, blob)))
      : target.blobs;
    if (blobs.length === 0) continue;
    try {
      await deleteBlobs(target.id, blobs, { signal: providerAbortSignal(context) });
    } catch (error) {
      if (!isMissingObjectError(error)) {
        return {
          kind: 'retry',
          errorCode: 'blob_delete_failed',
          httpStatusClass: 'error',
        };
      }
    }
    if (deletedBlobs) {
      for (const blob of blobs) deletedBlobs.add(blobKey(target.id, blob));
    }
  }
  return undefined;
}

type BatchCleanupResult = {
  progress: UserDeletionTaskProgress;
  outcome?: DeletionHandlerOutcome;
};

async function cleanupSessionRows(
  rows: SessionRow[],
  context: DeletionHandlerContext,
  progress: UserDeletionTaskProgress
): Promise<BatchCleanupResult> {
  let currentProgress = progress;
  const cleanedIds: string[] = [];

  const flush = async (): Promise<void> => {
    if (cleanedIds.length === 0) return;
    const ids = cleanedIds.splice(0);
    await db.delete(cliSessions).where(inArray(cliSessions.session_id, ids));
    currentProgress = incrementProcessed(currentProgress, ids.length);
  };

  for (const row of rows) {
    const reserve = continueIfLowTime(context, currentProgress);
    if (reserve) {
      await flush();
      return {
        outcome: { kind: 'continue', progress: currentProgress },
        progress: currentProgress,
      };
    }

    const blobOutcome = await deleteBlobTargets(copyTargetsForRow(row), context);
    if (blobOutcome) {
      await flush();
      return { outcome: blobOutcome, progress: currentProgress };
    }

    const afterBlobs = continueIfLowTime(context, currentProgress);
    if (afterBlobs) {
      await flush();
      return {
        outcome: { kind: 'continue', progress: currentProgress },
        progress: currentProgress,
      };
    }

    cleanedIds.push(row.id);
  }

  await flush();
  return { progress: currentProgress };
}

async function cleanupSharedRows(
  rows: SharedRow[],
  context: DeletionHandlerContext,
  progress: UserDeletionTaskProgress
): Promise<BatchCleanupResult> {
  let currentProgress = progress;
  const pendingIds = new Set(rows.map(row => row.id));
  const deletedBlobs = new Set<string>();

  for (let attempt = 0; attempt < SHARED_ROW_CLEANUP_ATTEMPTS; attempt += 1) {
    if (pendingIds.size === 0) return { progress: currentProgress };

    const reserve = continueIfLowTime(context, currentProgress);
    if (reserve) {
      return {
        outcome: { kind: 'continue', progress: currentProgress },
        progress: currentProgress,
      };
    }

    const candidateIds = [...pendingIds];
    const batch = await db.transaction(async tx => {
      const lockedRows = await tx
        .select({
          share_id: sharedCliSessions.share_id,
          api_conversation_history_blob_url: sharedCliSessions.api_conversation_history_blob_url,
          task_metadata_blob_url: sharedCliSessions.task_metadata_blob_url,
          ui_messages_blob_url: sharedCliSessions.ui_messages_blob_url,
          git_state_blob_url: sharedCliSessions.git_state_blob_url,
          pending_copy_ids: sharedCliSessions.pending_copy_ids,
        })
        .from(sharedCliSessions)
        .where(inArray(sharedCliSessions.share_id, candidateIds))
        .orderBy(asc(sharedCliSessions.share_id))
        .for('update');

      const lockedIds = new Set<string>();
      const toDeleteIds: string[] = [];
      const toClean: { targets: BlobCopyTarget[] }[] = [];

      for (const locked of lockedRows) {
        lockedIds.add(locked.share_id);
        const targets = copyTargetsForRow({
          kind: 'shared',
          id: locked.share_id,
          api_conversation_history_blob_url: locked.api_conversation_history_blob_url,
          task_metadata_blob_url: locked.task_metadata_blob_url,
          ui_messages_blob_url: locked.ui_messages_blob_url,
          git_state_blob_url: locked.git_state_blob_url,
          pending_copy_ids: locked.pending_copy_ids,
        }).filter(target => target.blobs.some(blob => !deletedBlobs.has(blobKey(target.id, blob))));

        if (targets.length > 0) {
          toClean.push({ targets });
        } else {
          toDeleteIds.push(locked.share_id);
        }
      }

      if (toDeleteIds.length > 0) {
        const stop = continueIfLowTime(context, currentProgress);
        if (stop) {
          return { kind: 'outcome' as const, outcome: stop };
        }
        await tx.delete(sharedCliSessions).where(inArray(sharedCliSessions.share_id, toDeleteIds));
      }

      const missingIds = candidateIds.filter(id => !lockedIds.has(id));
      return { kind: 'work' as const, toDeleteIds, toClean, missingIds };
    });

    if (batch.kind === 'outcome') {
      return { outcome: batch.outcome, progress: currentProgress };
    }

    for (const id of batch.toDeleteIds) pendingIds.delete(id);
    for (const id of batch.missingIds) pendingIds.delete(id);
    const removedCount = batch.toDeleteIds.length + batch.missingIds.length;
    if (removedCount > 0) {
      currentProgress = incrementProcessed(currentProgress, removedCount);
    }

    if (batch.toClean.length === 0) continue;

    for (const item of batch.toClean) {
      const reserveBeforeBlobs = continueIfLowTime(context, currentProgress);
      if (reserveBeforeBlobs) {
        return {
          outcome: { kind: 'continue', progress: currentProgress },
          progress: currentProgress,
        };
      }
      const deleteOutcome = await deleteBlobTargets(item.targets, context, deletedBlobs);
      if (deleteOutcome) return { outcome: deleteOutcome, progress: currentProgress };
    }

    const afterBlobs = continueIfLowTime(context, currentProgress);
    if (afterBlobs) {
      return {
        outcome: { kind: 'continue', progress: currentProgress },
        progress: currentProgress,
      };
    }
  }

  if (pendingIds.size > 0) {
    return {
      outcome: { kind: 'continue', progress: currentProgress },
      progress: currentProgress,
    };
  }
  return { progress: currentProgress };
}

export const handleCliV1Blobs: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  const stop = continueIfLowTime(context, step.progress_json);
  if (stop) return stop;

  const rows = await loadCliV1Rows(userId);
  const startedEmpty = (step.progress_json.processed_count ?? 0) === 0 && rows.length === 0;
  if (rows.length === 0) {
    return startedEmpty
      ? { kind: 'not_applicable' }
      : { kind: 'succeeded', progress: step.progress_json };
  }

  let progress = step.progress_json;
  const sharedRows = rows.filter((row): row is SharedRow => row.kind === 'shared');
  const sessionRows = rows.filter((row): row is SessionRow => row.kind === 'session');

  if (sharedRows.length > 0) {
    const result = await cleanupSharedRows(sharedRows, context, progress);
    progress = result.progress;
    if (result.outcome) return result.outcome;
  }

  if (sessionRows.length > 0) {
    const result = await cleanupSessionRows(sessionRows, context, progress);
    progress = result.progress;
    if (result.outcome) return result.outcome;
  }

  const remaining = await loadCliV1Rows(userId);
  if (remaining.length > 0) {
    return { kind: 'continue', progress };
  }
  return { kind: 'succeeded', progress };
};
