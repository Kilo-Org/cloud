import 'server-only';

import { and, asc, eq, lte } from 'drizzle-orm';
import { cloud_agent_webhook_trigger_cleanups } from '@kilocode/db/schema';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { deleteWorkerTrigger, isWebhookAgentConfigured } from './webhook-agent-client';

const MAX_CLEANUP_BATCH = 50;
const BASE_RETRY_DELAY_MS = 60 * 1000;
const MAX_RETRY_DELAY_MS = 24 * 60 * 60 * 1000;

export type WebhookTriggerCleanupEntry = {
  userId: string;
  triggerId: string;
};

export type WebhookTriggerCleanupSummary = {
  processed: number;
  deleted: number;
  failed: number;
};

function retryDelayMs(attempts: number): number {
  const exponent = Math.min(Math.max(attempts - 1, 0), 5);
  return Math.min(BASE_RETRY_DELAY_MS * 2 ** exponent, MAX_RETRY_DELAY_MS);
}

export async function enqueueWebhookTriggerCleanups(
  executor: DrizzleConnection,
  entries: readonly WebhookTriggerCleanupEntry[]
): Promise<void> {
  if (entries.length === 0) return;
  await executor
    .insert(cloud_agent_webhook_trigger_cleanups)
    .values(entries.map(entry => ({ user_id: entry.userId, trigger_id: entry.triggerId })))
    .onConflictDoNothing();
}

async function recordCleanupFailure(userId: string, triggerId: string, now: Date): Promise<void> {
  try {
    const [row] = await db
      .select({ attempts: cloud_agent_webhook_trigger_cleanups.attempts })
      .from(cloud_agent_webhook_trigger_cleanups)
      .where(
        and(
          eq(cloud_agent_webhook_trigger_cleanups.user_id, userId),
          eq(cloud_agent_webhook_trigger_cleanups.trigger_id, triggerId)
        )
      );
    const attempts = (row?.attempts ?? 0) + 1;
    await db
      .update(cloud_agent_webhook_trigger_cleanups)
      .set({
        attempts,
        next_attempt_at: new Date(now.getTime() + retryDelayMs(attempts)).toISOString(),
      })
      .where(
        and(
          eq(cloud_agent_webhook_trigger_cleanups.user_id, userId),
          eq(cloud_agent_webhook_trigger_cleanups.trigger_id, triggerId)
        )
      );
  } catch (error) {
    console.warn(
      '[webhook-trigger-cleanup] Failed to record worker trigger cleanup retry:',
      triggerId,
      error
    );
  }
}

/**
 * Best-effort removal of a worker trigger after its registry row is deleted.
 * A failure leaves the queued row backed off so the cleanup route retries it.
 */
export async function completeWebhookTriggerCleanup(
  userId: string,
  triggerId: string,
  options: { now?: Date } = {}
): Promise<boolean> {
  if (!isWebhookAgentConfigured()) return false;
  const now = options.now ?? new Date();
  try {
    const result = await deleteWorkerTrigger(userId, undefined, triggerId);
    if (!result.success) {
      console.warn(
        '[webhook-trigger-cleanup] Failed to delete worker trigger:',
        triggerId,
        result.error
      );
      await recordCleanupFailure(userId, triggerId, now);
      return false;
    }
    await db
      .delete(cloud_agent_webhook_trigger_cleanups)
      .where(
        and(
          eq(cloud_agent_webhook_trigger_cleanups.user_id, userId),
          eq(cloud_agent_webhook_trigger_cleanups.trigger_id, triggerId)
        )
      );
    return true;
  } catch (error) {
    console.warn('[webhook-trigger-cleanup] Failed to delete worker trigger:', triggerId, error);
    await recordCleanupFailure(userId, triggerId, now);
    return false;
  }
}

/** Processes due queued trigger deletions in a bounded batch. Safe to call concurrently. */
export async function processWebhookTriggerCleanups(
  options: { limit?: number; now?: Date; deadlineMs?: number } = {}
): Promise<WebhookTriggerCleanupSummary> {
  const summary: WebhookTriggerCleanupSummary = { processed: 0, deleted: 0, failed: 0 };
  if (!isWebhookAgentConfigured()) return summary;
  const now = options.now ?? new Date();
  const deadlineMs = options.deadlineMs ?? Infinity;
  const limit = Math.min(Math.max(1, options.limit ?? MAX_CLEANUP_BATCH), MAX_CLEANUP_BATCH);
  const rows = await db
    .select({
      userId: cloud_agent_webhook_trigger_cleanups.user_id,
      triggerId: cloud_agent_webhook_trigger_cleanups.trigger_id,
    })
    .from(cloud_agent_webhook_trigger_cleanups)
    .where(lte(cloud_agent_webhook_trigger_cleanups.next_attempt_at, now.toISOString()))
    .orderBy(
      asc(cloud_agent_webhook_trigger_cleanups.next_attempt_at),
      asc(cloud_agent_webhook_trigger_cleanups.created_at),
      asc(cloud_agent_webhook_trigger_cleanups.id)
    )
    .limit(limit);
  if (rows.length === 0 || Date.now() >= deadlineMs) return summary;

  for (const row of rows) {
    if (Date.now() >= deadlineMs) break;
    summary.processed += 1;
    const deleted = await completeWebhookTriggerCleanup(row.userId, row.triggerId, { now });
    if (deleted) summary.deleted += 1;
    else summary.failed += 1;
  }
  return summary;
}
