import {
  WEBHOOK_TRIGGER_ERASURE_MALFORMED_ERROR,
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
  type WebhookTriggerErasureCreatorDetach,
  type WebhookTriggerErasureOutboxPayload,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import pLimit from 'p-limit';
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
const ORG_TRIGGER_DETACH_CONCURRENCY = 4;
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

function isStringRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.values(value).every(item => typeof item === 'string');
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
    (candidate.personalTriggerRowIds === undefined ||
      isStringRecord(candidate.personalTriggerRowIds)) &&
    Array.isArray(candidate.organizationTriggers) &&
    candidate.organizationTriggers.every(item => {
      if (typeof item !== 'object' || item === null) return false;
      const entry = item as Record<string, unknown>;
      return (
        typeof entry.triggerId === 'string' &&
        typeof entry.organizationId === 'string' &&
        (entry.rowId === undefined || typeof entry.rowId === 'string') &&
        (entry.clearedProfileId === undefined || typeof entry.clearedProfileId === 'string') &&
        (entry.deleteTrigger === undefined || typeof entry.deleteTrigger === 'boolean')
      );
    }) &&
    (candidate.organizationCreatorDetach === undefined ||
      isOrganizationCreatorDetach(candidate.organizationCreatorDetach))
  );
}

function isOrganizationCreatorDetach(value: unknown): value is WebhookTriggerErasureCreatorDetach {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    Array.isArray(candidate.organizationIds) &&
    candidate.organizationIds.every(item => typeof item === 'string') &&
    typeof candidate.createdBefore === 'string'
  );
}

type LiveOrganizationTrigger = {
  id: string;
  triggerId: string;
  organizationId: string;
  profileId: string | null;
};

async function readLiveOrganizationTriggers(triggerIds: readonly string[]) {
  if (triggerIds.length === 0) {
    return {
      byId: new Map<string, LiveOrganizationTrigger>(),
      byOrgTrigger: new Map<string, LiveOrganizationTrigger>(),
    };
  }
  const rows = await db
    .select({
      id: cloud_agent_webhook_triggers.id,
      triggerId: cloud_agent_webhook_triggers.trigger_id,
      organizationId: cloud_agent_webhook_triggers.organization_id,
      profileId: cloud_agent_webhook_triggers.profile_id,
    })
    .from(cloud_agent_webhook_triggers)
    .where(
      and(
        isNotNull(cloud_agent_webhook_triggers.organization_id),
        inArray(cloud_agent_webhook_triggers.trigger_id, [...new Set(triggerIds)])
      )
    );
  const byId = new Map<string, LiveOrganizationTrigger>();
  const byOrgTrigger = new Map<string, LiveOrganizationTrigger>();
  for (const row of rows) {
    if (row.organizationId === null) continue;
    const entry = {
      id: row.id,
      triggerId: row.triggerId,
      organizationId: row.organizationId,
      profileId: row.profileId ?? null,
    };
    byId.set(entry.id, entry);
    byOrgTrigger.set(`${entry.organizationId}:${entry.triggerId}`, entry);
  }
  return { byId, byOrgTrigger };
}

async function clearOrganizationCreatorExecution(
  userId: string,
  detach: WebhookTriggerErasureCreatorDetach,
  options: WebhookTriggerErasureOptions
): Promise<void> {
  if (detach.organizationIds.length === 0) return;
  const { getOrgWorkerTriggerExecutionUserIds, getWorkerTrigger, updateWorkerTrigger } =
    await import('@/lib/webhook-agent/webhook-agent-client');
  const limit = pLimit(ORG_TRIGGER_DETACH_CONCURRENCY);
  for (const organizationId of detach.organizationIds) {
    const rows = await db
      .select({
        id: cloud_agent_webhook_triggers.id,
        triggerId: cloud_agent_webhook_triggers.trigger_id,
      })
      .from(cloud_agent_webhook_triggers)
      .where(
        and(
          eq(cloud_agent_webhook_triggers.organization_id, organizationId),
          inArray(cloud_agent_webhook_triggers.target_type, ['cloud_agent', 'cloud_agent_chat']),
          sql`${cloud_agent_webhook_triggers.created_at} <= ${detach.createdBefore}::timestamptz`
        )
      );
    if (rows.length === 0) continue;
    const triggerIds = rows.map(row => row.triggerId);
    let executionUserIds: Map<string, string | null>;
    const batch = await getOrgWorkerTriggerExecutionUserIds(
      organizationId,
      triggerIds,
      workerCallOptions(options.deadlineMs, options.signal)
    );
    if (batch.supported) {
      const unreadableTriggerId = batch.unreadableTriggerIds?.values().next().value;
      if (unreadableTriggerId !== undefined) {
        throw new Error(
          `Failed to read webhook trigger ${unreadableTriggerId} execution identity before creator cleanup`
        );
      }
      for (const row of rows) {
        if (!batch.executionUserIds.has(row.triggerId)) {
          throw new Error(
            `Failed to read webhook trigger ${row.triggerId} execution identity before creator cleanup`
          );
        }
      }
      executionUserIds = batch.executionUserIds;
    } else {
      const entries = await Promise.all(
        triggerIds.map(triggerId =>
          limit(async () => {
            const result = await getWorkerTrigger(
              undefined,
              organizationId,
              triggerId,
              workerCallOptions(options.deadlineMs, options.signal)
            );
            if (result.found === 'error') {
              throw new Error(
                `Failed to read webhook trigger ${triggerId} before creator cleanup: ${result.error}`
              );
            }
            return [
              triggerId,
              result.found ? (result.config.executionUserId ?? null) : null,
            ] as const;
          })
        )
      );
      executionUserIds = new Map(entries);
    }
    for (const row of rows) {
      const workerExecutionUserId = executionUserIds.get(row.triggerId) ?? null;
      if (workerExecutionUserId === userId) {
        const [current] = await db
          .select({ id: cloud_agent_webhook_triggers.id })
          .from(cloud_agent_webhook_triggers)
          .where(eq(cloud_agent_webhook_triggers.id, row.id))
          .limit(1);
        if (!current) continue;
        const updated = await updateWorkerTrigger(
          undefined,
          organizationId,
          row.triggerId,
          { clearExecutionUserId: userId },
          workerCallOptions(options.deadlineMs, options.signal)
        );
        if (!updated.success && !updated.isNotFound) {
          throw new Error(
            `Failed to clear creator from webhook trigger ${row.triggerId}: ${updated.error}`
          );
        }
      } else if (workerExecutionUserId !== null) {
        continue;
      }
      // Retries may observe that the worker already cleared the creator while a
      // previous registry update failed, so reconcile under the row/user guard.
      await db
        .update(cloud_agent_webhook_triggers)
        .set({ execution_user_id: null })
        .where(
          and(
            eq(cloud_agent_webhook_triggers.id, row.id),
            eq(cloud_agent_webhook_triggers.execution_user_id, userId)
          )
        );
    }
  }
}

/**
 * Deletes the personal Trigger DOs captured for an erased account and clears
 * the deleted creator's profile from organization triggers that outlive it.
 * Calls are idempotent so both the post-commit attempt and cron retries can
 * safely rerun after a partial failure.
 */
export async function purgeWebhookTriggersForErasure(
  payload: WebhookTriggerErasureOutboxPayload,
  options: WebhookTriggerErasureOptions = {}
): Promise<void> {
  const creatorDetach = payload.organizationCreatorDetach;
  if (
    payload.personalTriggerIds.length === 0 &&
    payload.organizationTriggers.length === 0 &&
    (creatorDetach?.organizationIds.length ?? 0) === 0
  ) {
    return;
  }

  const { deleteWorkerTrigger, updateWorkerTrigger } =
    await import('@/lib/webhook-agent/webhook-agent-client');

  if (payload.personalTriggerIds.length > 0) {
    const livePersonalRows = await db
      .select({ triggerId: cloud_agent_webhook_triggers.trigger_id })
      .from(cloud_agent_webhook_triggers)
      .where(
        and(
          eq(cloud_agent_webhook_triggers.user_id, payload.userId),
          isNull(cloud_agent_webhook_triggers.organization_id),
          inArray(cloud_agent_webhook_triggers.trigger_id, payload.personalTriggerIds)
        )
      );
    const livePersonalTriggerIds = new Set(livePersonalRows.map(row => row.triggerId));
    for (const triggerId of payload.personalTriggerIds) {
      const expectedRowId = payload.personalTriggerRowIds?.[triggerId];
      if (expectedRowId === undefined && livePersonalTriggerIds.has(triggerId)) continue;
      const purge = await deleteWorkerTrigger(payload.userId, undefined, triggerId, {
        ...workerCallOptions(options.deadlineMs, options.signal),
        ...(expectedRowId !== undefined ? { registryRowId: expectedRowId } : {}),
      });
      if (!purge.success) {
        throw new Error(
          `Failed to purge webhook trigger ${triggerId} before account deletion: ${purge.error ?? 'unknown error'}`
        );
      }
    }
  }

  if (payload.organizationTriggers.length > 0) {
    const { byId, byOrgTrigger } = await readLiveOrganizationTriggers(
      payload.organizationTriggers.map(trigger => trigger.triggerId)
    );
    for (const trigger of payload.organizationTriggers) {
      const key = `${trigger.organizationId}:${trigger.triggerId}`;
      const liveEntry = trigger.deleteTrigger
        ? byOrgTrigger.get(key)
        : trigger.rowId
          ? byId.get(trigger.rowId)
          : byOrgTrigger.get(key);
      if (trigger.deleteTrigger) {
        if (trigger.rowId === undefined && liveEntry) continue;
        const deleted = await deleteWorkerTrigger(
          undefined,
          trigger.organizationId,
          trigger.triggerId,
          {
            ...workerCallOptions(options.deadlineMs, options.signal),
            ...(trigger.rowId !== undefined ? { registryRowId: trigger.rowId } : {}),
          }
        );
        if (!deleted.success) {
          throw new Error(
            `Failed to remove webhook trigger ${trigger.triggerId} before account deletion: ${deleted.error ?? 'unknown error'}`
          );
        }
        continue;
      }
      if (
        trigger.rowId &&
        (!liveEntry ||
          liveEntry.triggerId !== trigger.triggerId ||
          liveEntry.organizationId !== trigger.organizationId)
      ) {
        continue;
      }
      if (
        trigger.clearedProfileId !== undefined &&
        (!liveEntry ||
          liveEntry.triggerId !== trigger.triggerId ||
          liveEntry.organizationId !== trigger.organizationId ||
          liveEntry.profileId !== null)
      ) {
        continue;
      }
      if (trigger.clearedProfileId === undefined && liveEntry?.profileId != null) {
        continue;
      }
      const detached = await updateWorkerTrigger(
        undefined,
        trigger.organizationId,
        trigger.triggerId,
        trigger.clearedProfileId !== undefined
          ? { clearProfileId: trigger.clearedProfileId }
          : { profileId: null },
        workerCallOptions(options.deadlineMs, options.signal)
      );
      if (!detached.success && !detached.isNotFound) {
        throw new Error(
          `Failed to clear deleted profile from webhook trigger ${trigger.triggerId} before account deletion: ${detached.error ?? 'unknown error'}`
        );
      }
    }
  }

  if (creatorDetach) {
    await clearOrganizationCreatorExecution(payload.userId, creatorDetach, options);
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
    id: marker.id,
    expectedMarkerData: marker.payload,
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
            error: WEBHOOK_TRIGGER_ERASURE_MALFORMED_ERROR,
          });
          if (failed) summary.failed += 1;
        } else {
          summary.failed += 1;
        }
        continue;
      }

      try {
        await purgeWebhookTriggersForErasure(row.payload, { deadlineMs: deadlineAt });
        const deleted = await deleteWebhookTriggerErasure(db, row.payload.userId, {
          id: row.id,
          claimedAt,
          expectedMarkerData: row.payload,
        });
        if (deleted) {
          summary.delivered += 1;
        } else {
          const released = await releaseWebhookTriggerErasureClaim(db, {
            id: row.id,
            claimedAt,
          });
          if (released) summary.retried += 1;
        }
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
