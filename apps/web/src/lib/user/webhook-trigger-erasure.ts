import {
  claimDueWebhookTriggerErasures,
  deleteWebhookTriggerErasure,
  getWebhookTriggerErasure,
  isWebhookTriggerRegistered,
  markInviteEmailFailed,
  markInviteEmailRetry,
  reclaimStaleWebhookTriggerErasures,
  rearmFailedWebhookTriggerErasures,
  releaseWebhookTriggerErasureClaim,
} from '@kilocode/db/external-side-effect-outbox';
import type { WebhookTriggerErasureOutboxPayload } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS } from '@/lib/bounded-service-fetch';

export type WebhookTriggerErasureOptions = {
  deadlineMs?: number;
  signal?: AbortSignal;
  /** Identifies a specific queued cleanup marker; defaults to the user erasure id. */
  outboxId?: string;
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

function isOrganizationTriggerList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      item =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as Record<string, unknown>).triggerId === 'string' &&
        typeof (item as Record<string, unknown>).organizationId === 'string'
    )
  );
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
    isOrganizationTriggerList(candidate.organizationTriggers) &&
    (candidate.deleteOrganizationTriggers === undefined ||
      isOrganizationTriggerList(candidate.deleteOrganizationTriggers))
  );
}

/**
 * Resolves which organization triggers in one organization execute as the
 * given user. Fails when the worker cannot answer for any candidate so a
 * partial answer is never mistaken for "no matching trigger".
 *
 * The batched endpoint is used where available; older workers fall back to
 * bounded per-trigger reads.
 */
export async function findOrganizationTriggersExecutingAsUser(
  organizationId: string,
  triggerIds: readonly string[],
  executionUserId: string,
  options: WebhookTriggerErasureOptions = {}
): Promise<{ triggerId: string; organizationId: string }[]> {
  const uniqueTriggerIds = [...new Set(triggerIds)];
  if (uniqueTriggerIds.length === 0) return [];

  const { getOrgWorkerTriggerExecutionUserIds, getWorkerTrigger } =
    await import('@/lib/webhook-agent/webhook-agent-client');
  const batch = await getOrgWorkerTriggerExecutionUserIds(
    organizationId,
    uniqueTriggerIds,
    workerCallOptions(options.deadlineMs, options.signal)
  );
  if (batch.supported) {
    if (batch.failedTriggerIds && batch.failedTriggerIds.length > 0) {
      throw new Error(
        `Failed to read trigger execution identity for ${batch.failedTriggerIds[0]} in organization ${organizationId}`
      );
    }
    return uniqueTriggerIds
      .filter(triggerId => batch.executionUserIds.get(triggerId) === executionUserId)
      .map(triggerId => ({ triggerId, organizationId }));
  }

  const matches: { triggerId: string; organizationId: string }[] = [];
  const concurrency = 4;
  for (let index = 0; index < uniqueTriggerIds.length; index += concurrency) {
    const chunk = uniqueTriggerIds.slice(index, index + concurrency);
    const results = await Promise.all(
      chunk.map(async triggerId => {
        const result = await getWorkerTrigger(
          undefined,
          organizationId,
          triggerId,
          workerCallOptions(options.deadlineMs, options.signal)
        );
        if (result.found === 'error') {
          throw new Error(
            `Failed to read trigger execution identity for ${triggerId} in organization ${organizationId}: ${result.error}`
          );
        }
        return result.found && (result.config.executionUserId ?? null) === executionUserId
          ? triggerId
          : null;
      })
    );
    for (const triggerId of results) {
      if (triggerId) matches.push({ triggerId, organizationId });
    }
  }
  return matches;
}

/**
 * Deletes the personal Trigger DOs captured for an erased account and clears
 * the deleted creator's profile from organization triggers that outlive it.
 * Organization triggers executing as an erased user are deleted outright.
 * Calls are idempotent so both the post-commit attempt and cron retries can
 * safely rerun after a partial failure. A trigger recreated in the registry
 * after the erasure is skipped, and one failing trigger does not stop the
 * remaining cleanup items.
 */
export async function purgeWebhookTriggersForErasure(
  payload: WebhookTriggerErasureOutboxPayload,
  options: WebhookTriggerErasureOptions = {}
): Promise<void> {
  const deleteOrganizationTriggers = payload.deleteOrganizationTriggers ?? [];
  if (
    payload.personalTriggerIds.length === 0 &&
    payload.organizationTriggers.length === 0 &&
    deleteOrganizationTriggers.length === 0
  ) {
    return;
  }

  const { deleteWorkerTrigger, updateWorkerTrigger } =
    await import('@/lib/webhook-agent/webhook-agent-client');
  const failures: string[] = [];
  const attempt = async (work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  };

  for (const triggerId of payload.personalTriggerIds) {
    await attempt(async () => {
      if (await isWebhookTriggerRegistered(db, { userId: payload.userId }, triggerId)) {
        return;
      }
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
    });
  }

  for (const trigger of payload.organizationTriggers) {
    await attempt(async () => {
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
    });
  }

  for (const trigger of deleteOrganizationTriggers) {
    await attempt(async () => {
      if (
        await isWebhookTriggerRegistered(
          db,
          { organizationId: trigger.organizationId },
          trigger.triggerId
        )
      ) {
        return;
      }
      const purge = await deleteWorkerTrigger(
        undefined,
        trigger.organizationId,
        trigger.triggerId,
        workerCallOptions(options.deadlineMs, options.signal)
      );
      if (!purge.success) {
        throw new Error(
          `Failed to purge organization webhook trigger ${trigger.triggerId} before account deletion: ${purge.error ?? 'unknown error'}`
        );
      }
    });
  }

  if (failures.length > 0) {
    throw new Error(failures.join('; '));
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
  const marker = options.outboxId
    ? await getWebhookTriggerErasure(db, userId, options.outboxId)
    : await getWebhookTriggerErasure(db, userId);
  if (!marker) return;
  if (!isWebhookTriggerErasurePayload(marker.payload)) return;

  await purgeWebhookTriggersForErasure(marker.payload, options);
  if (options.outboxId) {
    await deleteWebhookTriggerErasure(db, userId, options.outboxId);
  } else {
    await deleteWebhookTriggerErasure(db, userId);
  }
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
        await deleteWebhookTriggerErasure(db, row.payload.userId, row.invitation_id);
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
