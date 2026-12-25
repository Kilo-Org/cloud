import {
  claimDueWebhookTriggerErasures,
  deleteWebhookTriggerErasure,
  deleteWebhookTriggerErasureById,
  getWebhookTriggerErasure,
  getWebhookTriggerErasureById,
  markInviteEmailFailed,
  markInviteEmailRetry,
  reclaimStaleWebhookTriggerErasures,
  rearmFailedWebhookTriggerErasures,
  releaseWebhookTriggerErasureClaim,
} from '@kilocode/db/external-side-effect-outbox';
import type { WebhookTriggerErasureOutboxPayload } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS } from '@/lib/bounded-service-fetch';
import {
  deactivateOrganizationWebhookTriggers,
  listRegisteredOrganizationTriggerIds,
  listRegisteredPersonalTriggerIds,
  organizationTriggerKey,
} from '@/lib/user/webhook-trigger-registry';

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
    candidate.organizationTriggers.every(item => {
      if (typeof item !== 'object' || item === null) return false;
      const trigger = item as Record<string, unknown>;
      return (
        typeof trigger.triggerId === 'string' &&
        typeof trigger.organizationId === 'string' &&
        (trigger.registryId === undefined || typeof trigger.registryId === 'string') &&
        (trigger.action === undefined ||
          trigger.action === 'clearProfile' ||
          trigger.action === 'disableExecutionUser')
      );
    })
  );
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
  if (payload.personalTriggerIds.length === 0 && payload.organizationTriggers.length === 0) {
    return;
  }

  const {
    deleteWorkerTrigger,
    updateWorkerTrigger,
    getOrgWorkerTriggerExecutionUserIds,
    getWorkerTrigger,
  } = await import('@/lib/webhook-agent/webhook-agent-client');

  // A personal trigger recreated with the same id after the registry row was
  // removed owns the worker config now; leave it alone so retried cleanup
  // cannot delete the replacement.
  const registeredPersonalTriggerIds =
    payload.personalTriggerIds.length > 0
      ? await listRegisteredPersonalTriggerIds(payload.userId, payload.personalTriggerIds)
      : new Set<string>();

  for (const triggerId of payload.personalTriggerIds) {
    if (registeredPersonalTriggerIds.has(triggerId)) continue;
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

  if (payload.organizationTriggers.length === 0) return;

  const identified = payload.organizationTriggers.filter(
    trigger => trigger.registryId !== undefined
  );
  const registeredOrganizationTriggers =
    identified.length > 0
      ? await listRegisteredOrganizationTriggerIds(
          identified.map(trigger => ({
            organizationId: trigger.organizationId,
            triggerId: trigger.triggerId,
          }))
        )
      : new Map<string, string>();
  const currentTriggers = payload.organizationTriggers.filter(
    trigger =>
      trigger.registryId === undefined ||
      registeredOrganizationTriggers.get(
        organizationTriggerKey(trigger.organizationId, trigger.triggerId)
      ) === trigger.registryId
  );

  for (const trigger of currentTriggers) {
    if (trigger.action === 'disableExecutionUser') continue;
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

  const identityCleanups = currentTriggers.filter(
    trigger => trigger.action === 'disableExecutionUser'
  );
  if (identityCleanups.length === 0) return;

  const cleanupByOrganization = new Map<
    string,
    WebhookTriggerErasureOutboxPayload['organizationTriggers']
  >();
  for (const trigger of identityCleanups) {
    const group = cleanupByOrganization.get(trigger.organizationId);
    if (group) group.push(trigger);
    else cleanupByOrganization.set(trigger.organizationId, [trigger]);
  }

  for (const [organizationId, triggers] of cleanupByOrganization) {
    const triggerIds = triggers.map(trigger => trigger.triggerId);
    const callOptions = workerCallOptions(options.deadlineMs, options.signal);
    const batch = await getOrgWorkerTriggerExecutionUserIds(
      organizationId,
      triggerIds,
      callOptions
    );
    let matching: typeof triggers;
    if (batch.supported) {
      for (const trigger of triggers) {
        if (!batch.executionUserIds.has(trigger.triggerId)) {
          throw new Error(
            `Failed to read webhook trigger ${trigger.triggerId} before account deletion: execution identity unavailable`
          );
        }
      }
      matching = triggers.filter(
        trigger => batch.executionUserIds.get(trigger.triggerId) === payload.userId
      );
    } else {
      matching = [];
      for (const trigger of triggers) {
        const workerResult = await getWorkerTrigger(
          undefined,
          organizationId,
          trigger.triggerId,
          workerCallOptions(options.deadlineMs, options.signal)
        );
        if (workerResult.found === 'error') {
          throw new Error(
            `Failed to read webhook trigger ${trigger.triggerId} before account deletion: ${workerResult.error}`
          );
        }
        if (
          workerResult.found === true &&
          (workerResult.config.executionUserId ?? null) === payload.userId
        ) {
          matching.push(trigger);
        }
      }
    }

    const deactivatedRegistryIds: string[] = [];
    for (const trigger of matching) {
      const disabled = await updateWorkerTrigger(
        undefined,
        organizationId,
        trigger.triggerId,
        { isActive: false },
        workerCallOptions(options.deadlineMs, options.signal)
      );
      if (!disabled.success) {
        if (disabled.isNotFound) continue;
        throw new Error(
          `Failed to disable webhook trigger ${trigger.triggerId} before account deletion: ${disabled.error ?? 'unknown error'}`
        );
      }
      if (trigger.registryId) deactivatedRegistryIds.push(trigger.registryId);
    }
    await deactivateOrganizationWebhookTriggers(deactivatedRegistryIds);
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
  await deleteWebhookTriggerErasure(db, userId);
}

/**
 * Attempts the queued cleanup immediately after a recovery transaction
 * commits. Failures leave the durable marker in place for cron retry.
 */
export async function flushWebhookTriggerErasureById(
  outboxId: string,
  options: WebhookTriggerErasureOptions = {}
): Promise<void> {
  const marker = await getWebhookTriggerErasureById(db, outboxId);
  if (!marker) return;
  if (!isWebhookTriggerErasurePayload(marker.payload)) return;

  await purgeWebhookTriggersForErasure(marker.payload, options);
  await deleteWebhookTriggerErasureById(db, marker.id);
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
        await deleteWebhookTriggerErasureById(db, row.id);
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
