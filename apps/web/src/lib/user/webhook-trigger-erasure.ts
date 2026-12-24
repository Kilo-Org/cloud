import {
  claimDueWebhookTriggerErasures,
  deleteWebhookTriggerErasure,
  deleteWebhookTriggerRegistryRow,
  getWebhookTriggerErasure,
  getWebhookTriggerRegistryId,
  markInviteEmailFailed,
  markInviteEmailRetry,
  reclaimStaleWebhookTriggerErasures,
  rearmFailedWebhookTriggerErasures,
  releaseWebhookTriggerErasureClaim,
} from '@kilocode/db/external-side-effect-outbox';
import type {
  WebhookTriggerErasureOrganizationTarget,
  WebhookTriggerErasureOutboxPayload,
} from '@kilocode/db/schema';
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
// Markers written before registry row identities were captured cannot name
// their row. Deleting with this sentinel removes worker state that predates
// row identities while leaving a configuration owned by a newer row intact.
const UNCAPTURED_REGISTRY_ROW_ID = 'legacy-uncaptured-registry-row';

function remainingBudgetMs(deadlineMs: number | undefined): number | undefined {
  if (deadlineMs === undefined) return undefined;
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) throw new Error(DEADLINE_EXCEEDED_MESSAGE);
  return Math.min(CONTROL_PLANE_UPSTREAM_BUDGET_MS, remaining);
}

function workerCallOptions(
  deadlineMs: number | undefined,
  signal: AbortSignal | undefined,
  expectedRegistryRowId?: string
): { budgetMs?: number; signal?: AbortSignal; expectedRegistryRowId?: string } {
  const budgetMs = remainingBudgetMs(deadlineMs);
  return {
    ...(budgetMs !== undefined ? { budgetMs } : {}),
    ...(signal ? { signal } : {}),
    ...(expectedRegistryRowId ? { expectedRegistryRowId } : {}),
  };
}

function isOrganizationTriggerList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(item => {
      if (typeof item !== 'object' || item === null) return false;
      const candidate = item as Record<string, unknown>;
      return (
        typeof candidate.triggerId === 'string' &&
        typeof candidate.organizationId === 'string' &&
        (candidate.registryId === undefined || typeof candidate.registryId === 'string')
      );
    })
  );
}

function isStringRecord(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every(item => typeof item === 'string')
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
    (candidate.personalTriggerRegistryIds === undefined ||
      isStringRecord(candidate.personalTriggerRegistryIds)) &&
    isOrganizationTriggerList(candidate.organizationTriggers) &&
    (candidate.deleteOrganizationTriggers === undefined ||
      isOrganizationTriggerList(candidate.deleteOrganizationTriggers)) &&
    (candidate.resolveOrganizationTriggers === undefined ||
      isOrganizationTriggerList(candidate.resolveOrganizationTriggers))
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
    const missingTriggerId = uniqueTriggerIds.find(
      triggerId => !batch.executionUserIds.has(triggerId)
    );
    if (missingTriggerId !== undefined) {
      throw new Error(
        `Failed to read trigger execution identity for ${missingTriggerId} in organization ${organizationId}`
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
 * Organization triggers executing as an erased user are deleted outright, and
 * legacy organization triggers are resolved by the worker here instead of in
 * the erasure transaction. Calls are idempotent so both the post-commit attempt
 * and cron retries can safely rerun after a partial failure. A trigger
 * recreated after the captured registry row was removed keeps its worker state
 * because deletes carry that row identity (or an uncaptured-row sentinel for
 * older markers), and one failing trigger does not stop the remaining cleanup
 * items while the shared deadline lasts.
 */
export async function purgeWebhookTriggersForErasure(
  payload: WebhookTriggerErasureOutboxPayload,
  options: WebhookTriggerErasureOptions = {}
): Promise<void> {
  const deleteOrganizationTriggers = payload.deleteOrganizationTriggers ?? [];
  const resolveOrganizationTriggers = payload.resolveOrganizationTriggers ?? [];
  if (
    payload.personalTriggerIds.length === 0 &&
    payload.organizationTriggers.length === 0 &&
    deleteOrganizationTriggers.length === 0 &&
    resolveOrganizationTriggers.length === 0
  ) {
    return;
  }

  const { deleteWorkerTrigger, updateWorkerTrigger } =
    await import('@/lib/webhook-agent/webhook-agent-client');
  const failures: string[] = [];
  const deadlinePassed = () => options.deadlineMs !== undefined && Date.now() >= options.deadlineMs;
  const assertBeforeDeadline = () => {
    if (deadlinePassed()) throw new Error(DEADLINE_EXCEEDED_MESSAGE);
  };
  const attempt = async (work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      if (deadlinePassed()) throw error;
      failures.push(error instanceof Error ? error.message : String(error));
    }
  };
  const cleanupCapturedTrigger = async (params: {
    organizationId: string | undefined;
    triggerId: string;
    registryId: string | undefined;
  }): Promise<void> => {
    const owner = params.organizationId
      ? { organizationId: params.organizationId }
      : { userId: payload.userId };
    if (params.registryId !== undefined) {
      const registeredId = await getWebhookTriggerRegistryId(db, owner, params.triggerId);
      if (registeredId !== null && registeredId !== params.registryId) {
        return;
      }
      if (registeredId === params.registryId) {
        // Only the captured row identity can be removed; a concurrently recreated
        // row keeps its registry row and its worker configuration.
        await deleteWebhookTriggerRegistryRow(db, params.registryId);
        const remainingId = await getWebhookTriggerRegistryId(db, owner, params.triggerId);
        if (remainingId === params.registryId) {
          throw new Error(`Failed to remove webhook trigger ${params.triggerId} from the registry`);
        }
      }
    } else {
      const registeredId = await getWebhookTriggerRegistryId(db, owner, params.triggerId);
      if (registeredId !== null) return;
    }
    const purge = await deleteWorkerTrigger(
      params.organizationId ? undefined : payload.userId,
      params.organizationId,
      params.triggerId,
      workerCallOptions(
        options.deadlineMs,
        options.signal,
        params.registryId ?? UNCAPTURED_REGISTRY_ROW_ID
      )
    );
    if (!purge.success) {
      const label = params.organizationId
        ? `organization webhook trigger ${params.triggerId}`
        : `webhook trigger ${params.triggerId}`;
      throw new Error(
        `Failed to purge ${label} before account deletion: ${purge.error ?? 'unknown error'}`
      );
    }
  };

  for (const triggerId of payload.personalTriggerIds) {
    assertBeforeDeadline();
    await attempt(() =>
      cleanupCapturedTrigger({
        organizationId: undefined,
        triggerId,
        registryId: payload.personalTriggerRegistryIds?.[triggerId],
      })
    );
  }

  for (const trigger of payload.organizationTriggers) {
    assertBeforeDeadline();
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
    assertBeforeDeadline();
    await attempt(() =>
      cleanupCapturedTrigger({
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        registryId: trigger.registryId,
      })
    );
  }

  const resolveByOrganization = new Map<string, WebhookTriggerErasureOrganizationTarget[]>();
  for (const trigger of resolveOrganizationTriggers) {
    assertBeforeDeadline();
    const targets = resolveByOrganization.get(trigger.organizationId) ?? [];
    targets.push(trigger);
    resolveByOrganization.set(trigger.organizationId, targets);
  }
  for (const [organizationId, targets] of resolveByOrganization) {
    assertBeforeDeadline();
    const eligible: WebhookTriggerErasureOrganizationTarget[] = [];
    for (const target of targets) {
      assertBeforeDeadline();
      if (target.registryId !== undefined) {
        let registeredId: string | null;
        try {
          registeredId = await getWebhookTriggerRegistryId(
            db,
            { organizationId },
            target.triggerId
          );
        } catch (error) {
          if (deadlinePassed()) throw error;
          failures.push(error instanceof Error ? error.message : String(error));
          continue;
        }
        if (registeredId !== null && registeredId !== target.registryId) {
          // A different registry row now owns this trigger ID.
          continue;
        }
      }
      eligible.push(target);
    }
    if (eligible.length === 0) continue;
    let matches: { triggerId: string; organizationId: string }[];
    try {
      matches = await findOrganizationTriggersExecutingAsUser(
        organizationId,
        eligible.map(target => target.triggerId),
        payload.userId,
        { deadlineMs: options.deadlineMs, signal: options.signal }
      );
    } catch (error) {
      if (deadlinePassed()) throw error;
      failures.push(error instanceof Error ? error.message : String(error));
      continue;
    }
    const targetsByTriggerId = new Map(eligible.map(target => [target.triggerId, target] as const));
    for (const match of matches) {
      assertBeforeDeadline();
      const target = targetsByTriggerId.get(match.triggerId);
      if (!target) continue;
      await attempt(() =>
        cleanupCapturedTrigger({
          organizationId,
          triggerId: target.triggerId,
          registryId: target.registryId,
        })
      );
    }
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
