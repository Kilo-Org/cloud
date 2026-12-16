import 'server-only';

import { asc, eq, lte } from 'drizzle-orm';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { github_signing_key_cleanups } from '@kilocode/db/schema';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { GitHubSigningKeyKmsError, getGitHubSigningKeyManager } from './signing-key-kms';

export type GitHubSigningKeyCleanupReason =
  | 'replaced'
  | 'removed'
  | 'revoked'
  | 'disconnected'
  | 'user_deleted'
  | 'abandoned';

function logCleanupFailure(event: string, errorCode: string): void {
  logExceptInTest(JSON.stringify({ event, errorCode }));
}

export async function enqueueGitHubSigningKeyCleanup(
  executor: DrizzleConnection,
  kmsKeyArn: string,
  reason: GitHubSigningKeyCleanupReason
): Promise<void> {
  await executor
    .insert(github_signing_key_cleanups)
    .values({ kms_key_arn: kmsKeyArn, reason })
    .onConflictDoNothing();
}

/**
 * Best-effort immediate retirement after the DB transaction committed (or after a failed
 * creation). A transient failure leaves the cleanup row for the cron route.
 */
export async function completeGitHubSigningKeyCleanup(kmsKeyArn: string): Promise<boolean> {
  try {
    const manager = getGitHubSigningKeyManager();
    await manager.scheduleKeyDeletion(kmsKeyArn);
    await db
      .delete(github_signing_key_cleanups)
      .where(eq(github_signing_key_cleanups.kms_key_arn, kmsKeyArn));
    return true;
  } catch (error) {
    const errorCode = error instanceof GitHubSigningKeyKmsError ? error.code : 'KmsCleanupFailed';
    logCleanupFailure('github_user_signing_key_cleanup_deferred', errorCode);
    return false;
  }
}

export type GitHubSigningKeyCleanupSummary = {
  processed: number;
  scheduled: number;
  alreadyUnavailable: number;
  failed: number;
};

const MAX_CLEANUP_BATCH = 50;
const BASE_RETRY_DELAY_MS = 60 * 60 * 1000;
const MAX_RETRY_DELAY_MS = 24 * 60 * 60 * 1000;

function retryDelayMs(attempts: number): number {
  const exponent = Math.min(Math.max(attempts - 1, 0), 5);
  return Math.min(BASE_RETRY_DELAY_MS * 2 ** exponent, MAX_RETRY_DELAY_MS);
}

/** Processes due retired-key rows in a bounded batch. Safe to call concurrently. */
export async function processGitHubSigningKeyCleanups(
  options: { limit?: number; now?: Date } = {}
): Promise<GitHubSigningKeyCleanupSummary> {
  const now = options.now ?? new Date();
  const limit = Math.min(Math.max(1, options.limit ?? MAX_CLEANUP_BATCH), MAX_CLEANUP_BATCH);
  const rows = await db
    .select()
    .from(github_signing_key_cleanups)
    .where(lte(github_signing_key_cleanups.next_attempt_at, now.toISOString()))
    .orderBy(asc(github_signing_key_cleanups.next_attempt_at))
    .limit(limit);
  const summary: GitHubSigningKeyCleanupSummary = {
    processed: rows.length,
    scheduled: 0,
    alreadyUnavailable: 0,
    failed: 0,
  };
  if (rows.length === 0) return summary;

  let manager: ReturnType<typeof getGitHubSigningKeyManager>;
  try {
    manager = getGitHubSigningKeyManager();
  } catch (error) {
    logCleanupFailure(
      'github_user_signing_key_cleanup_failed',
      error instanceof GitHubSigningKeyKmsError ? error.code : 'KmsConfigurationUnavailable'
    );
    summary.failed = rows.length;
    return summary;
  }

  for (const row of rows) {
    try {
      const result = await manager.scheduleKeyDeletion(row.kms_key_arn);
      await db
        .delete(github_signing_key_cleanups)
        .where(eq(github_signing_key_cleanups.kms_key_arn, row.kms_key_arn));
      if (result === 'scheduled') summary.scheduled += 1;
      else summary.alreadyUnavailable += 1;
    } catch (error) {
      const code = error instanceof GitHubSigningKeyKmsError ? error.code : 'KmsCleanupFailed';
      if (error instanceof GitHubSigningKeyKmsError && !error.retryable) {
        await db
          .delete(github_signing_key_cleanups)
          .where(eq(github_signing_key_cleanups.kms_key_arn, row.kms_key_arn));
        summary.alreadyUnavailable += 1;
        continue;
      }
      const attempts = row.attempts + 1;
      await db
        .update(github_signing_key_cleanups)
        .set({
          attempts,
          next_attempt_at: new Date(now.getTime() + retryDelayMs(attempts)).toISOString(),
        })
        .where(eq(github_signing_key_cleanups.kms_key_arn, row.kms_key_arn));
      summary.failed += 1;
      logCleanupFailure('github_user_signing_key_cleanup_failed', code);
    }
  }
  return summary;
}
