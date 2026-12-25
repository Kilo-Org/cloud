import {
  claimDueWebhookTriggerErasures,
  deleteWebhookTriggerErasure,
  getWebhookTriggerErasure,
  markInviteEmailFailed,
  markInviteEmailRetry,
  reclaimStaleWebhookTriggerErasures,
  rearmFailedWebhookTriggerErasures,
  releaseWebhookTriggerErasureClaim,
} from '@kilocode/db/external-side-effect-outbox';
import {
  cloud_agent_webhook_triggers,
  type WebhookTriggerErasureOutboxPayload,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS } from '@/lib/bounded-service-fetch';

export type WebhookTriggerErasureOptions = {
  deadlineMs?: number;
  signal?: AbortSignal;
};

export type WebhookTriggerErasureSummary = {
  reclaimed: number;
  claimed: number;
  delivered: number;
  retried: number;
  failed: number;
};

export const WEBHOOK_TRIGGER_ERASURE_CLEANUP_BUDGET_MS = 30_000;

const DEFAULT_CLAIM_LIMIT = 100;
const DEADLINE_EXCEEDED_MESSAGE =
  'Account deletion deadline exceeded while cleaning up webhook triggers';

function remainingBudgetMs(deadlineMs: number | undefined): number | undefined {
  if (deadlineMs === undefined) return undefined;
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) throw new Error(DEADLINE_EXCEEDED_MESSAGE);
  return Math.min(CONTROL_PLANE_UPSTREAM_BUDGET_MS, remaining);
}

function workerCallOptions(
  deadlineMs: number | undefined,
  signal: AbortSignal | undefined
): { budgetMs?: number; signal?: AbortSignal } {
  const budgetMs = remainingBudgetMs(deadlineMs);
  return {
    ...(budgetMs !== undefined ? { budgetMs } : {}),
    ...(signal ? { signal } : {}),
  };
}

function isWebhookTriggerErasurePayload(
  value: unknown
): value is WebhookTriggerErasureOutboxPayload {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.userId === 'string' &&
    Array.isArray(candidate.personalTriggerIds) &&
    candidate.personalTriggerIds.every(item => typeof item === 'string') &&
    Array.isArray(candidate.organizationTriggers) &&
    candidate.organizationTriggers.every(
      item =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as Record<string, unknown>).triggerId === 'string' &&
        typeof (item as Record<string, unknown>).organizationId === 'string'
    )
  );
}

async function livePersonalTriggerIds(userId: string, triggerIds: string[]): Promise<Set<string>> {
  if (triggerIds.length === 0) return new Set();
  const rows = await db
    .select({ triggerId: cloud_agent_webhook_triggers.trigger_id })
    .from(cloud_agent_webhook_triggers)
    .where(
      and(
        eq(cloud_agent_webhook_triggers.user_id, userId),
        isNull(cloud_agent_webhook_triggers.organization_id),
        inArray(cloud_agent_webhook_triggers.trigger_id, triggerIds)
      )
    );
  return new Set(rows.map(row => row.triggerId));
}

/**
 * Deletes the personal Trigger DOs captured for an erased account and clears
 * the deleted creator's profile from organization triggers that outlive it.
 * Calls are idempotent so both the post-commit attempt and cron retries can
 * safely rerun after a partial failure. Personal triggers recreated by the
 * account after erasure are left alone.
 */
export async function purgeWebhookTriggersForErasure(
  payload: WebhookTriggerErasureOutboxPayload,
  options: WebhookTriggerErasureOptions = {}
): Promise<void> {
  if (payload.personalTriggerIds.length === 0 && payload.organizationTriggers.length === 0) {
    return;
  }

  const { deleteWorkerTrigger, updateWorkerTrigger } =
    await import('@/lib/webhook-agent/webhook-agent-client');
  const liveTriggerIds = await livePersonalTriggerIds(payload.userId, payload.personalTriggerIds);

  for (const triggerId of payload.personalTriggerIds) {
    if (liveTriggerIds.has(triggerId)) continue;
    const purge = await deleteWorkerTrigger(
      payload.userId,
      undefined,
      triggerId,
      workerCallOptions(options.deadlineMs, options.signal)
    );
    if (!purge.success) {
      throw new Error(
        `Failed to purge webhook trigger ${triggerId} before account deletion: ${purge.error ?? 'unknown error'}`
      );
    }
  }

  for (const trigger of payload.organizationTriggers) {
    const detached = await updateWorkerTrigger(
      undefined,
      trigger.organizationId,
      trigger.triggerId,
      { profileId: null },
      workerCallOptions(options.deadlineMs, options.signal)
    );
    if (!detached.success && !detached.isNotFound) {
      throw new Error(
        `Failed to clear deleted profile from webhook trigger ${trigger.triggerId} before account deletion: ${detached.error ?? 'unknown error'}`
      );
    }
  }
}

/**
 * Attempts the queued cleanup immediately after the erasure transaction
 * commits. Failures leave the durable marker in place for cron retry.
 */
export async function flushWebhookTriggerErasureForUser(
  userId: string,
  options: WebhookTriggerErasureOptions = {}
): Promise<void> {
  const marker = await getWebhookTriggerErasure(db, userId);
  if (!marker) return;
  if (!isWebhookTriggerErasurePayload(marker.payload)) return;

  await purgeWebhookTriggersForErasure(marker.payload, options);
  await deleteWebhookTriggerErasure(db, userId, {
    claimedAt: marker.claimed_at,
    payload: marker.payload,
  });
}

/**
 * Cron drainer for durable webhook trigger erasure cleanups written atomically
 * with account anonymization. Claims are fenced so concurrent drainers never
 * process the same row, and a deadline stop releases the claim without
 * consuming an attempt.
 */
export async function dispatchQueuedWebhookTriggerErasures(
  params: { limit?: number; deadlineMs?: number } = {}
): Promise<WebhookTriggerErasureSummary> {
  const [reclaimedRows, rearmedRows] = await Promise.all([
    reclaimStaleWebhookTriggerErasures(db),
    rearmFailedWebhookTriggerErasures(db),
  ]);
  const requestedLimit = params.limit ?? DEFAULT_CLAIM_LIMIT;
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.floor(requestedLimit))
    : DEFAULT_CLAIM_LIMIT;
  const deadlineAt = params.deadlineMs ?? Date.now() + WEBHOOK_TRIGGER_ERASURE_CLEANUP_BUDGET_MS;
  const summary: WebhookTriggerErasureSummary = {
    reclaimed: reclaimedRows.length + rearmedRows.length,
    claimed: 0,
    delivered: 0,
    retried: 0,
    failed: 0,
  };

  let remaining = limit;
  while (remaining > 0 && Date.now() < deadlineAt) {
    const rows = await claimDueWebhookTriggerErasures(db, remaining);
    if (rows.length === 0) break;
    summary.claimed += rows.length;
    remaining -= rows.length;

    for (const row of rows) {
      const claimedAt = row.claimed_at;
      if (!claimedAt || !isWebhookTriggerErasurePayload(row.payload)) {
        if (claimedAt) {
          const failed = await markInviteEmailFailed(db, {
            id: row.id,
            claimedAt,
            error: 'webhook_trigger_erasure_malformed',
          });
          if (failed) summary.failed += 1;
        } else {
          summary.failed += 1;
        }
        continue;
      }

      try {
        await purgeWebhookTriggersForErasure(row.payload, { deadlineMs: deadlineAt });
        await deleteWebhookTriggerErasure(db, row.payload.userId, {
          claimedAt,
          payload: row.payload,
        });
        summary.delivered += 1;
      } catch (error) {
        if (Date.now() >= deadlineAt) {
          const released = await releaseWebhookTriggerErasureClaim(db, {
            id: row.id,
            claimedAt,
          });
          if (released) summary.retried += 1;
        } else {
          const retry = await markInviteEmailRetry(db, {
            id: row.id,
            claimedAt,
            error: 'webhook_trigger_erasure_failed',
          });
          if (retry?.outcome === 'failed') summary.failed += 1;
          else if (retry) summary.retried += 1;
        }
        console.warn('Webhook trigger erasure deferred', {
          errorName: error instanceof Error ? error.name : 'Unknown',
        });
      }
    }
  }

  return summary;
}
