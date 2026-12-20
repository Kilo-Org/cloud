import { sql } from 'drizzle-orm';
import type { UserDeletionTaskProgress } from '@kilocode/db/schema-types';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { getPostgresErrorCode } from '@/lib/db-errors';
import {
  USER_DELETION_ANONYMIZE_MIN_STATEMENT_TIMEOUT_MS,
  USER_DELETION_ANONYMIZE_PAGE_TIMEOUT_MS,
  USER_DELETION_ANONYMIZE_TIMEOUT_BUFFER_MS,
} from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import type {
  DeletionHandlerContext,
  DeletionHandlerOutcome,
} from '@/lib/user/deletion-queue/deletion-types';
import {
  assertCurrentClaim,
  continueIfLowTime,
  incrementProcessed,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';
import {
  clearBlockedByUserIdPage,
  deleteOwnedByUserIdPage,
  OWNED_BY_USER_DELETE_PAGE_SIZE,
  OWNED_BY_USER_DELETE_TABLES,
  type OwnedByUserDeleteTable,
} from '@/lib/user/owned-by-user-batch-delete';
import { purgeUserPendingUploads } from '@/lib/r2/cloud-agent-pending-uploads';
import { ClaudeProfileDeletionError, deleteUserClaudeProfiles } from '@/lib/claude-billing/delete';

type DrainResult =
  | { kind: 'drained'; progress: UserDeletionTaskProgress | undefined }
  | DeletionHandlerOutcome;

async function drainOwnedTable(params: {
  userId: string;
  table: OwnedByUserDeleteTable;
  context: DeletionHandlerContext;
  progress: UserDeletionTaskProgress | undefined;
}): Promise<DrainResult> {
  return drainPages({
    context: params.context,
    progress: params.progress,
    deletePage: tx =>
      deleteOwnedByUserIdPage(tx, params.table, params.userId, OWNED_BY_USER_DELETE_PAGE_SIZE),
  });
}

async function drainPages(params: {
  context: DeletionHandlerContext;
  progress: UserDeletionTaskProgress | undefined;
  deletePage: (tx: DrizzleTransaction) => Promise<number>;
}): Promise<DrainResult> {
  let progress = params.progress;
  while (true) {
    const stop = continueIfLowTime(params.context, progress);
    if (stop) return stop;

    let deleted: number;
    try {
      deleted = await db.transaction(async tx => {
        await tx.execute(
          sql.raw(`SET LOCAL statement_timeout = ${USER_DELETION_ANONYMIZE_PAGE_TIMEOUT_MS}`)
        );
        return params.deletePage(tx);
      });
    } catch (error) {
      const code = getPostgresErrorCode(error);
      if (code === '57014') {
        return {
          kind: 'retry',
          errorCode: 'anonymize_page_timeout',
          httpStatusClass: 'error',
          progress,
        };
      }
      if (code === '40001' || code === '40P01') {
        return {
          kind: 'retry',
          errorCode: 'anonymize_page_failed',
          httpStatusClass: 'error',
          progress,
        };
      }
      throw error;
    }

    if (deleted === 0) return { kind: 'drained', progress };
    progress = incrementProcessed(progress, deleted);
  }
}

export const handleAnonymize: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  const stop = continueIfLowTime(context);
  if (stop) return stop;
  try {
    await deleteUserClaudeProfiles(userId);
  } catch (error) {
    return {
      kind:
        error instanceof ClaudeProfileDeletionError && !error.retryable
          ? 'needs_attention'
          : 'retry',
      errorCode: 'claude_profile_cleanup_failed',
    };
  }

  let progress = step.progress_json;
  for (const table of OWNED_BY_USER_DELETE_TABLES) {
    const drained = await drainOwnedTable({ userId, table, context, progress });
    if (drained.kind !== 'drained') return drained;
    progress = drained.progress ?? progress;
  }

  const blockedDrained = await drainPages({
    context,
    progress,
    deletePage: tx => clearBlockedByUserIdPage(tx, userId, OWNED_BY_USER_DELETE_PAGE_SIZE),
  });
  if (blockedDrained.kind !== 'drained') return blockedDrained;
  progress = blockedDrained.progress ?? progress;

  const lostBeforePurge = await assertCurrentClaim(context);
  if (lostBeforePurge) return lostBeforePurge;

  await purgeUserPendingUploads(userId);

  const remainingMs = context.remainingMs();
  if (
    remainingMs - USER_DELETION_ANONYMIZE_TIMEOUT_BUFFER_MS <
    USER_DELETION_ANONYMIZE_MIN_STATEMENT_TIMEOUT_MS
  ) {
    return { kind: 'continue', progress };
  }

  const lostAfterPurge = await assertCurrentClaim(context);
  if (lostAfterPurge) return lostAfterPurge;

  return (progress?.processed_count ?? 0) > 0
    ? { kind: 'succeeded', progress }
    : { kind: 'succeeded' };
};
