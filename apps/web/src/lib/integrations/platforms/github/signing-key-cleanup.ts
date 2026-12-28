import 'server-only';

import { asc, eq, inArray, lte, sql } from 'drizzle-orm';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { github_signing_key_cleanups, user_github_app_tokens } from '@kilocode/db/schema';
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

export async function isGitHubSigningKeyInUse(
  executor: DrizzleConnection,
  kmsKeyArn: string
): Promise<boolean> {
  const [active] = await executor
    .select({ id: user_github_app_tokens.id })
    .from(user_github_app_tokens)
    .where(eq(user_github_app_tokens.signing_key_kms_key_arn, kmsKeyArn))
    .limit(1);
  return active !== undefined;
}

async function retireQueuedKey(
  manager: ReturnType<typeof getGitHubSigningKeyManager>,
  kmsKeyArn: string,
  reason: GitHubSigningKeyCleanupReason
) {
  if (reason === 'abandoned' && (await isGitHubSigningKeyInUse(db, kmsKeyArn))) {
    throw new GitHubSigningKeyKmsError('KmsKeyStillInUse');
  }
  const result = await manager.scheduleKeyDeletion(kmsKeyArn);
  await db
    .delete(github_signing_key_cleanups)
    .where(eq(github_signing_key_cleanups.kms_key_arn, kmsKeyArn));
  return result;
}

/**
 * Best-effort immediate retirement after the DB transaction committed (or after a failed
 * creation). A transient failure leaves the cleanup row for the cron route.
 */
export async function completeGitHubSigningKeyCleanup(kmsKeyArn: string): Promise<boolean> {
  try {
    const [row] = await db
      .select({ reason: github_signing_key_cleanups.reason })
      .from(github_signing_key_cleanups)
      .where(eq(github_signing_key_cleanups.kms_key_arn, kmsKeyArn));
    if (!row) return false;
    await retireQueuedKey(getGitHubSigningKeyManager(), kmsKeyArn, row.reason);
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
export const DEFAULT_CLEANUP_CONCURRENCY = 8;
const BASE_RETRY_DELAY_MS = 60 * 60 * 1000;
const MAX_RETRY_DELAY_MS = 24 * 60 * 60 * 1000;

function retryDelayMs(attempts: number): number {
  const exponent = Math.min(Math.max(attempts - 1, 0), 5);
  return Math.min(BASE_RETRY_DELAY_MS * 2 ** exponent, MAX_RETRY_DELAY_MS);
}

/** Processes due retired-key rows in a bounded batch. Safe to call concurrently. */
export async function processGitHubSigningKeyCleanups(
  options: { limit?: number; now?: Date; deadlineMs?: number; concurrency?: number } = {}
): Promise<GitHubSigningKeyCleanupSummary> {
  const now = options.now ?? new Date();
  const deadlineMs = options.deadlineMs ?? Infinity;
  const limit = Math.min(Math.max(1, options.limit ?? MAX_CLEANUP_BATCH), MAX_CLEANUP_BATCH);
  const concurrency = Math.min(
    Math.max(1, Math.trunc(options.concurrency ?? DEFAULT_CLEANUP_CONCURRENCY)),
    MAX_CLEANUP_BATCH
  );
  const rows = await db
    .select()
    .from(github_signing_key_cleanups)
    .where(lte(github_signing_key_cleanups.next_attempt_at, now.toISOString()))
    .orderBy(asc(github_signing_key_cleanups.next_attempt_at))
    .limit(limit);
  const summary: GitHubSigningKeyCleanupSummary = {
    processed: 0,
    scheduled: 0,
    alreadyUnavailable: 0,
    failed: 0,
  };
  if (rows.length === 0 || Date.now() >= deadlineMs) return summary;

  const activeAbandonedKeys = new Set<string>();
  const abandonedKeyArns = rows
    .filter(row => row.reason === 'abandoned')
    .map(row => row.kms_key_arn);
  if (abandonedKeyArns.length > 0) {
    const active = await db
      .select({ kmsKeyArn: user_github_app_tokens.signing_key_kms_key_arn })
      .from(user_github_app_tokens)
      .where(inArray(user_github_app_tokens.signing_key_kms_key_arn, abandonedKeyArns));
    for (const entry of active) {
      if (entry.kmsKeyArn !== null) activeAbandonedKeys.add(entry.kmsKeyArn);
    }
  }

  const terminalKeyArns: string[] = [];
  const failedKeyArnsByNextAttemptAt = new Map<string, string[]>();
  let manager: ReturnType<typeof getGitHubSigningKeyManager> | undefined;
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (true) {
      if (Date.now() >= deadlineMs) return;
      const index = nextIndex;
      if (index >= rows.length) return;
      nextIndex += 1;
      const row = rows[index];
      summary.processed += 1;
      let failureCode = 'KmsCleanupFailed';
      try {
        manager ??= getGitHubSigningKeyManager();
        if (row.reason === 'abandoned' && activeAbandonedKeys.has(row.kms_key_arn)) {
          throw new GitHubSigningKeyKmsError('KmsKeyStillInUse');
        }
        const result = await manager.scheduleKeyDeletion(row.kms_key_arn);
        terminalKeyArns.push(row.kms_key_arn);
        if (result === 'scheduled') summary.scheduled += 1;
        else summary.alreadyUnavailable += 1;
        continue;
      } catch (error) {
        failureCode = error instanceof GitHubSigningKeyKmsError ? error.code : 'KmsCleanupFailed';
      }
      const attempts = row.attempts + 1;
      const nextAttemptAt = new Date(now.getTime() + retryDelayMs(attempts)).toISOString();
      const failedKeyArns = failedKeyArnsByNextAttemptAt.get(nextAttemptAt) ?? [];
      failedKeyArns.push(row.kms_key_arn);
      failedKeyArnsByNextAttemptAt.set(nextAttemptAt, failedKeyArns);
      summary.failed += 1;
      logCleanupFailure('github_user_signing_key_cleanup_failed', failureCode);
    }
  }

  const workerCount = Math.min(concurrency, rows.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  if (terminalKeyArns.length > 0) {
    await db
      .delete(github_signing_key_cleanups)
      .where(inArray(github_signing_key_cleanups.kms_key_arn, terminalKeyArns));
  }
  for (const [nextAttemptAt, failedKeyArns] of failedKeyArnsByNextAttemptAt) {
    await db
      .update(github_signing_key_cleanups)
      .set({
        attempts: sql`${github_signing_key_cleanups.attempts} + 1`,
        next_attempt_at: nextAttemptAt,
      })
      .where(inArray(github_signing_key_cleanups.kms_key_arn, failedKeyArns));
  }
  return summary;
}
