import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { agent_environment_profiles, cloud_agent_webhook_triggers } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS } from '@/lib/bounded-service-fetch';

export type WebhookTriggerErasureOptions = {
  deadlineMs?: number;
  signal?: AbortSignal;
};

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

/**
 * Removes the worker storage that account erasure is about to orphan before the
 * database transaction runs. External side effects stay outside the erasure
 * transaction so a slow worker never holds the account-erasure locks, and a
 * failure leaves the registry rows intact for a retry.
 *
 * Organization triggers survive erasure, so any creator-owned profile they
 * reference has to be cleared from the live worker config as well; otherwise
 * the next projection would copy the deleted profile id back into PostgreSQL
 * and fail its RESTRICT foreign key.
 */
export async function prepareWebhookTriggersForErasure(
  userId: string,
  options: WebhookTriggerErasureOptions = {}
): Promise<void> {
  const personalTriggers = await db
    .select({ triggerId: cloud_agent_webhook_triggers.trigger_id })
    .from(cloud_agent_webhook_triggers)
    .where(
      and(
        eq(cloud_agent_webhook_triggers.user_id, userId),
        isNull(cloud_agent_webhook_triggers.organization_id)
      )
    );

  const organizationTriggers = await db
    .select({
      triggerId: cloud_agent_webhook_triggers.trigger_id,
      organizationId: cloud_agent_webhook_triggers.organization_id,
    })
    .from(cloud_agent_webhook_triggers)
    .where(
      and(
        isNotNull(cloud_agent_webhook_triggers.organization_id),
        inArray(
          cloud_agent_webhook_triggers.profile_id,
          db
            .select({ id: agent_environment_profiles.id })
            .from(agent_environment_profiles)
            .where(eq(agent_environment_profiles.owned_by_user_id, userId))
        )
      )
    );

  if (personalTriggers.length === 0 && organizationTriggers.length === 0) return;

  const { deleteWorkerTrigger, updateWorkerTrigger } =
    await import('@/lib/webhook-agent/webhook-agent-client');

  for (const trigger of personalTriggers) {
    const purge = await deleteWorkerTrigger(
      userId,
      undefined,
      trigger.triggerId,
      workerCallOptions(options.deadlineMs, options.signal)
    );
    if (!purge.success) {
      throw new Error(
        `Failed to purge webhook trigger ${trigger.triggerId} before account deletion: ${purge.error ?? 'unknown error'}`
      );
    }
  }

  for (const trigger of organizationTriggers) {
    if (trigger.organizationId === null) continue;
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
