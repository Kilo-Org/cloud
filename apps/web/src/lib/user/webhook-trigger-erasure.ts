import { and, eq, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import pLimit from 'p-limit';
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
  organization_memberships,
  type WebhookTriggerErasureOutboxPayload,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS, untilAborted } from '@/lib/bounded-service-fetch';

export type WebhookTriggerErasureOptions = {
  deadlineMs?: number;
  signal?: AbortSignal;
  outboxId?: string;
};

export type WebhookTriggerErasureSummary = {
  reclaimed: number;
  claimed: number;
  delivered: number;
  retried: number;
  failed: number;
};

export type CreatorRunOrganizationTrigger = {
  id: string;
  triggerId: string;
  organizationId: string;
};

export type CreatorRunTriggerScanOptions = { deadlineMs?: number; signal?: AbortSignal };

export const WEBHOOK_TRIGGER_ERASURE_CLEANUP_BUDGET_MS = 30_000;

const DEFAULT_CLAIM_LIMIT = 100;
const CREATOR_RUN_TRIGGER_SCAN_CONCURRENCY = 4;
const DEADLINE_EXCEEDED_MESSAGE =
  'Account deletion deadline exceeded while cleaning up webhook triggers';
const CREATOR_RUN_TRIGGER_SCAN_DEADLINE_MESSAGE =
  'Account recovery deadline exceeded while verifying organization webhook triggers';

function remainingBudgetMs(
  deadlineMs: number | undefined,
  exceededMessage = DEADLINE_EXCEEDED_MESSAGE
): number | undefined {
  if (deadlineMs === undefined) return undefined;
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) throw new Error(exceededMessage);
  return Math.min(CONTROL_PLANE_UPSTREAM_BUDGET_MS, remaining);
}

function workerCallOptions(
  deadlineMs: number | undefined,
  signal: AbortSignal | undefined,
  exceededMessage?: string
): { budgetMs?: number; signal?: AbortSignal } {
  const budgetMs = remainingBudgetMs(deadlineMs, exceededMessage);
  return {
    ...(budgetMs !== undefined ? { budgetMs } : {}),
    ...(signal ? { signal } : {}),
  };
}

function scanAbortReason(firstError: unknown, signal: AbortSignal): unknown {
  return firstError ?? signal.reason ?? new Error(CREATOR_RUN_TRIGGER_SCAN_DEADLINE_MESSAGE);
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
        (trigger.action === undefined ||
          trigger.action === 'detach_profile' ||
          trigger.action === 'delete')
      );
    })
  );
}

/**
 * Finds organization triggers that run as the account: rows carrying its
 * persisted execution identity, plus legacy rows in its organizations whose
 * live worker configuration names it. Only rows without a persisted identity
 * need a worker lookup. The scan is bounded by a deadline and cancels queued
 * lookups after the first failure.
 */
export async function findCreatorRunOrganizationTriggers(
  userId: string,
  options: CreatorRunTriggerScanOptions = {}
): Promise<CreatorRunOrganizationTrigger[]> {
  options.signal?.throwIfAborted();
  const rows = await db
    .select({
      id: cloud_agent_webhook_triggers.id,
      triggerId: cloud_agent_webhook_triggers.trigger_id,
      organizationId: cloud_agent_webhook_triggers.organization_id,
      executionUserId: cloud_agent_webhook_triggers.execution_user_id,
    })
    .from(cloud_agent_webhook_triggers)
    .where(
      and(
        isNotNull(cloud_agent_webhook_triggers.organization_id),
        or(
          eq(cloud_agent_webhook_triggers.execution_user_id, userId),
          and(
            isNull(cloud_agent_webhook_triggers.execution_user_id),
            inArray(
              cloud_agent_webhook_triggers.organization_id,
              db
                .select({ organizationId: organization_memberships.organization_id })
                .from(organization_memberships)
                .where(eq(organization_memberships.kilo_user_id, userId))
            )
          )
        )
      )
    );
  if (rows.length === 0) return [];

  const persisted = rows.filter(row => row.executionUserId === userId);
  const legacyRows = rows.filter(row => row.executionUserId === null);
  if (legacyRows.length === 0) {
    options.signal?.throwIfAborted();
    return persisted.flatMap(row =>
      row.organizationId === null
        ? []
        : [{ id: row.id, triggerId: row.triggerId, organizationId: row.organizationId }]
    );
  }

  const deadlineMs = options.deadlineMs ?? Date.now() + WEBHOOK_TRIGGER_ERASURE_CLEANUP_BUDGET_MS;
  const parentSignal = options.signal;
  const controller = new AbortController();
  const abortFromParent = () => controller.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) abortFromParent();
    else parentSignal.addEventListener('abort', abortFromParent, { once: true });
  }
  let firstError: unknown;
  const deadlineTimer = setTimeout(
    () => controller.abort(new Error(CREATOR_RUN_TRIGGER_SCAN_DEADLINE_MESSAGE)),
    Math.max(0, deadlineMs - Date.now())
  );

  try {
    const { getWorkerTrigger } = await import('@/lib/webhook-agent/webhook-agent-client');
    const limit = pLimit(CREATOR_RUN_TRIGGER_SCAN_CONCURRENCY);
    const matches = await Promise.all(
      legacyRows.map(row =>
        limit(async (): Promise<CreatorRunOrganizationTrigger | null> => {
          if (controller.signal.aborted) {
            throw scanAbortReason(firstError, controller.signal);
          }
          const organizationId = row.organizationId;
          if (organizationId === null) return null;
          try {
            const options = workerCallOptions(
              deadlineMs,
              controller.signal,
              CREATOR_RUN_TRIGGER_SCAN_DEADLINE_MESSAGE
            );
            const result = await untilAborted(
              getWorkerTrigger(undefined, organizationId, row.triggerId, options),
              controller.signal
            );
            if (result.found === 'error') {
              throw new Error(
                `Unable to verify organization webhook trigger ${row.triggerId}: ${result.error}`
              );
            }
            if (!result.found || (result.config.executionUserId ?? null) !== userId) return null;
            return {
              id: row.id,
              triggerId: row.triggerId,
              organizationId,
            };
          } catch (error) {
            if (firstError === undefined) firstError = error;
            if (!controller.signal.aborted) controller.abort(firstError);
            throw firstError;
          }
        })
      )
    );
    const verified = matches.filter((row): row is CreatorRunOrganizationTrigger => row !== null);
    const byId = new Map<string, CreatorRunOrganizationTrigger>();
    for (const row of persisted) {
      if (row.organizationId === null) continue;
      byId.set(row.id, {
        id: row.id,
        triggerId: row.triggerId,
        organizationId: row.organizationId,
      });
    }
    for (const row of verified) byId.set(row.id, row);
    return [...byId.values()];
  } catch (error) {
    throw firstError ?? error;
  } finally {
    clearTimeout(deadlineTimer);
    parentSignal?.removeEventListener('abort', abortFromParent);
  }
}

/**
 * Deletes the personal Trigger DOs captured for an erased account, removes
 * organization triggers marked for deletion, and clears the deleted creator's
 * profile from organization triggers that outlive it. Calls are idempotent so
 * both the post-commit attempt and cron retries can safely rerun after a
 * partial failure.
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

  for (const triggerId of payload.personalTriggerIds) {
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
    if (trigger.action === 'delete') {
      const purge = await deleteWorkerTrigger(
        undefined,
        trigger.organizationId,
        trigger.triggerId,
        workerCallOptions(options.deadlineMs, options.signal)
      );
      if (!purge.success) {
        throw new Error(
          `Failed to purge webhook trigger ${trigger.triggerId}: ${purge.error ?? 'unknown error'}`
        );
      }
      continue;
    }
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
