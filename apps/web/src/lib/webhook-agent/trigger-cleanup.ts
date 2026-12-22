import 'server-only';

import { and, asc, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import {
  cloud_agent_webhook_trigger_cleanups,
  cloud_agent_webhook_triggers,
} from '@kilocode/db/schema';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { deleteWorkerTrigger, isWebhookAgentConfigured } from './webhook-agent-client';

const MAX_CLEANUP_BATCH = 50;
const BASE_RETRY_DELAY_MS = 60 * 1000;
const MAX_RETRY_DELAY_MS = 24 * 60 * 60 * 1000;
const MAX_RETRY_EXPONENT = 11;
const CLAIM_LEASE_MS = 2 * 60 * 1000;

export type WebhookTriggerCleanupEntry = {
  userId: string;
  triggerId: string;
};

export type WebhookTriggerCleanupSummary = {
  processed: number;
  deleted: number;
  failed: number;
};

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
    const exponent = sql`least(greatest(${cloud_agent_webhook_trigger_cleanups.attempts}, 0), ${MAX_RETRY_EXPONENT}::integer)`;
    const retryDelayMs = sql`least(${BASE_RETRY_DELAY_MS}::double precision * power(2::double precision, (${exponent})::double precision), ${MAX_RETRY_DELAY_MS}::double precision)`;
    await db
      .update(cloud_agent_webhook_trigger_cleanups)
      .set({
        attempts: sql`${cloud_agent_webhook_trigger_cleanups.attempts} + 1`,
        next_attempt_at: sql`${now.toISOString()}::timestamptz + (${retryDelayMs} * interval '1 millisecond')`,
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

async function deleteCleanupRow(userId: string, triggerId: string): Promise<void> {
  await db
    .delete(cloud_agent_webhook_trigger_cleanups)
    .where(
      and(
        eq(cloud_agent_webhook_trigger_cleanups.user_id, userId),
        eq(cloud_agent_webhook_trigger_cleanups.trigger_id, triggerId)
      )
    );
}

async function hasLivePersonalTrigger(userId: string, triggerId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: cloud_agent_webhook_triggers.id })
    .from(cloud_agent_webhook_triggers)
    .where(
      and(
        eq(cloud_agent_webhook_triggers.user_id, userId),
        eq(cloud_agent_webhook_triggers.trigger_id, triggerId),
        isNull(cloud_agent_webhook_triggers.organization_id)
      )
    )
    .limit(1);
  return row !== undefined;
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
  const now = options.now ?? new Date();
  try {
    if (await hasLivePersonalTrigger(userId, triggerId)) {
      await deleteCleanupRow(userId, triggerId);
      return true;
    }
    if (!isWebhookAgentConfigured()) return false;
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
    await deleteCleanupRow(userId, triggerId);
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
  if (Date.now() >= deadlineMs) return summary;
  const limit = Math.min(Math.max(1, options.limit ?? MAX_CLEANUP_BATCH), MAX_CLEANUP_BATCH);
  // Claim due rows in one transaction so concurrent runs skip each other's rows instead of
  // sending duplicate worker deletions. The lease keeps a crashed run's rows retryable.
  const rows = await db.transaction(async tx => {
    const due = await tx
      .select({
        id: cloud_agent_webhook_trigger_cleanups.id,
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
      .limit(limit)
      .for('update', { skipLocked: true });
    if (due.length === 0) return due;
    await tx
      .update(cloud_agent_webhook_trigger_cleanups)
      .set({ next_attempt_at: new Date(now.getTime() + CLAIM_LEASE_MS).toISOString() })
      .where(
        inArray(
          cloud_agent_webhook_trigger_cleanups.id,
          due.map(row => row.id)
        )
      );
    return due;
  });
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
