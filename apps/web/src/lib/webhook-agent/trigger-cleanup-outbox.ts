import 'server-only';

import pLimit from 'p-limit';
import { and, eq, isNotNull, isNull, or } from 'drizzle-orm';
import {
  cloud_agent_webhook_triggers,
  organization_memberships,
  type ExternalSideEffectOutboxRow,
  type WebhookTriggerCleanupOutboxPayload,
} from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  claimDueWebhookTriggerCleanups,
  enqueueWebhookTriggerCleanups,
  markInviteEmailDelivered,
  markInviteEmailFailed,
  markInviteEmailRetry,
  rearmFailedWebhookTriggerCleanups,
  reclaimStaleWebhookTriggerCleanups,
  releaseWebhookTriggerCleanupClaim,
  type WebhookTriggerCleanupOutboxInput,
} from '@kilocode/db/external-side-effect-outbox';
import {
  deleteWorkerTrigger,
  getWorkerTrigger,
  isWebhookAgentConfigured,
  updateWorkerTrigger,
} from './webhook-agent-client';

const DEFAULT_CLEANUP_LIMIT = 100;
const DEFAULT_CLEANUP_DEADLINE_MS = 15_000;
const CLEANUP_CONCURRENCY = 4;
const LEGACY_ORG_TRIGGER_SCAN_LIMIT = 500;

export type WebhookTriggerCleanupSummary = {
  reclaimed: number;
  claimed: number;
  delivered: number;
  retried: number;
  failed: number;
};

/**
 * Deactivates every trigger that runs as the recovered account and records the
 * worker-side cleanup in the durable outbox inside the caller's transaction.
 * Personal triggers are deleted after their worker object is removed; creator-
 * run organization triggers are deactivated on the worker and kept inactive in
 * PostgreSQL so the organization retains its record.
 */
export async function deactivateRecoveredWebhookTriggers(
  tx: DrizzleTransaction,
  kiloUserId: string
): Promise<WebhookTriggerCleanupOutboxInput[]> {
  const rows = await tx
    .update(cloud_agent_webhook_triggers)
    .set({ is_active: false })
    .where(
      or(
        and(
          eq(cloud_agent_webhook_triggers.user_id, kiloUserId),
          isNull(cloud_agent_webhook_triggers.organization_id)
        ),
        and(
          isNotNull(cloud_agent_webhook_triggers.organization_id),
          eq(cloud_agent_webhook_triggers.execution_user_id, kiloUserId)
        )
      )
    )
    .returning({
      id: cloud_agent_webhook_triggers.id,
      triggerId: cloud_agent_webhook_triggers.trigger_id,
      userId: cloud_agent_webhook_triggers.user_id,
      organizationId: cloud_agent_webhook_triggers.organization_id,
    });
  if (rows.length === 0) return [];
  const inputs = rows.map(row => ({
    triggerRowId: row.id,
    triggerId: row.triggerId,
    userId: row.userId,
    organizationId: row.organizationId,
  }));
  await enqueueWebhookTriggerCleanups(tx, inputs);
  return inputs;
}

/**
 * Records a cleanup marker for one trigger outside recovery's transaction.
 * Used when a trigger mutation raced with the account's credential reset.
 */
export async function enqueueTriggerCleanupForRow(input: {
  triggerRowId: string;
  triggerId: string;
  userId: string | null;
  organizationId: string | null;
}): Promise<void> {
  await enqueueWebhookTriggerCleanups(db, [input]);
}

async function backfillLegacyCreatorTrigger(
  row: { id: string; triggerId: string; organizationId: string },
  kiloUserId: string
): Promise<boolean> {
  return db.transaction(async tx => {
    const [updated] = await tx
      .update(cloud_agent_webhook_triggers)
      .set({
        is_active: false,
        execution_user_id: kiloUserId,
        updated_at: new Date().toISOString(),
      })
      .where(
        and(
          eq(cloud_agent_webhook_triggers.id, row.id),
          eq(cloud_agent_webhook_triggers.organization_id, row.organizationId),
          isNull(cloud_agent_webhook_triggers.execution_user_id)
        )
      )
      .returning({
        id: cloud_agent_webhook_triggers.id,
        triggerId: cloud_agent_webhook_triggers.trigger_id,
        userId: cloud_agent_webhook_triggers.user_id,
        organizationId: cloud_agent_webhook_triggers.organization_id,
      });
    if (!updated) return false;
    await enqueueWebhookTriggerCleanups(tx, [
      {
        triggerRowId: updated.id,
        triggerId: updated.triggerId,
        userId: updated.userId,
        organizationId: updated.organizationId,
      },
    ]);
    return true;
  });
}

/**
 * Rows created before `execution_user_id` was stored in PostgreSQL only name
 * their creator in the worker. The account must still be a direct organization
 * member for a creator-run trigger to execute, so scanning the organizations
 * the account still belongs to finds every trigger that can still run as it.
 */
async function sweepLegacyCreatorOrgTriggers(
  kiloUserId: string,
  deadlineAt: number
): Promise<string[]> {
  if (!isWebhookAgentConfigured() || Date.now() >= deadlineAt) return [];
  let candidates: Array<{ id: string; triggerId: string; organizationId: string | null }>;
  try {
    candidates = await db
      .select({
        id: cloud_agent_webhook_triggers.id,
        triggerId: cloud_agent_webhook_triggers.trigger_id,
        organizationId: cloud_agent_webhook_triggers.organization_id,
      })
      .from(cloud_agent_webhook_triggers)
      .innerJoin(
        organization_memberships,
        and(
          eq(
            organization_memberships.organization_id,
            cloud_agent_webhook_triggers.organization_id
          ),
          eq(organization_memberships.kilo_user_id, kiloUserId)
        )
      )
      .where(
        and(
          isNotNull(cloud_agent_webhook_triggers.organization_id),
          isNull(cloud_agent_webhook_triggers.execution_user_id)
        )
      )
      .orderBy(cloud_agent_webhook_triggers.created_at)
      .limit(LEGACY_ORG_TRIGGER_SCAN_LIMIT);
  } catch (error) {
    console.error('[webhook-trigger-cleanup] failed to scan legacy organization triggers', {
      error,
    });
    return [];
  }
  if (candidates.length > 0 && candidates.length === LEGACY_ORG_TRIGGER_SCAN_LIMIT) {
    console.error('[webhook-trigger-cleanup] legacy organization trigger scan hit its limit', {
      kiloUserId,
      limit: LEGACY_ORG_TRIGGER_SCAN_LIMIT,
    });
  }

  const collected: string[] = [];
  const limit = pLimit(CLEANUP_CONCURRENCY);
  await Promise.all(
    candidates.map(row =>
      limit(async () => {
        const organizationId = row.organizationId;
        if (!organizationId || Date.now() >= deadlineAt) return;
        try {
          const result = await getWorkerTrigger(undefined, organizationId, row.triggerId);
          if (result.found === 'error') {
            console.error('[webhook-trigger-cleanup] failed to inspect organization trigger', {
              triggerId: row.triggerId,
              organizationId,
              error: result.error,
            });
            return;
          }
          if (!result.found || result.config.executionUserId !== kiloUserId) return;
          if (await backfillLegacyCreatorTrigger({ ...row, organizationId }, kiloUserId)) {
            collected.push(row.id);
          }
        } catch (error) {
          console.error('[webhook-trigger-cleanup] failed to inspect organization trigger', {
            triggerId: row.triggerId,
            organizationId,
            error,
          });
        }
      })
    )
  );
  return collected;
}

type DispatchOutcome = 'delivered' | 'retried' | 'failed';

async function releaseClaim(row: ExternalSideEffectOutboxRow, claimedAt: string) {
  await releaseWebhookTriggerCleanupClaim(db, { id: row.id, claimedAt }).catch(error => {
    console.error('[webhook-trigger-cleanup] failed to release trigger cleanup claim', { error });
  });
}

async function markRetry(
  row: ExternalSideEffectOutboxRow,
  claimedAt: string,
  error: string
): Promise<DispatchOutcome> {
  const retry = await markInviteEmailRetry(db, { id: row.id, claimedAt, error }).catch(
    markError => {
      console.error('[webhook-trigger-cleanup] failed to record cleanup retry', {
        triggerRowId: row.invitation_id,
        error: markError,
      });
      return null;
    }
  );
  return retry?.outcome === 'failed' ? 'failed' : 'retried';
}

async function dispatchTriggerCleanup(
  row: ExternalSideEffectOutboxRow,
  deadlineAt: number
): Promise<DispatchOutcome> {
  const claimedAt = row.claimed_at;
  if (!claimedAt) {
    console.error('[webhook-trigger-cleanup] trigger cleanup row claimed without a claim token', {
      triggerRowId: row.invitation_id,
    });
    return 'failed';
  }
  if (Date.now() >= deadlineAt || !isWebhookAgentConfigured()) {
    await releaseClaim(row, claimedAt);
    return 'retried';
  }

  const payload = row.payload as Partial<WebhookTriggerCleanupOutboxPayload>;
  const triggerId = typeof payload.triggerId === 'string' ? payload.triggerId : '';
  const organizationId = typeof payload.organizationId === 'string' ? payload.organizationId : null;
  const userId = typeof payload.userId === 'string' ? payload.userId : null;
  if (!triggerId || (!organizationId && !userId)) {
    await markInviteEmailFailed(db, {
      id: row.id,
      claimedAt,
      error: 'webhook_trigger_cleanup_malformed',
    });
    return 'failed';
  }

  try {
    if (organizationId) {
      const result = await updateWorkerTrigger(undefined, organizationId, triggerId, {
        isActive: false,
      });
      if (!result.success && !result.isNotFound) {
        console.error('[webhook-trigger-cleanup] failed to deactivate organization trigger', {
          triggerId,
          organizationId,
          error: result.error,
        });
        return markRetry(row, claimedAt, result.error ?? 'worker update failed');
      }
    } else if (userId) {
      const result = await deleteWorkerTrigger(userId, undefined, triggerId);
      if (!result.success) {
        console.error('[webhook-trigger-cleanup] failed to delete personal trigger', {
          triggerId,
          userId,
          error: result.error,
        });
        return markRetry(row, claimedAt, result.error ?? 'worker delete failed');
      }
      await db
        .delete(cloud_agent_webhook_triggers)
        .where(
          and(
            eq(cloud_agent_webhook_triggers.id, row.invitation_id),
            eq(cloud_agent_webhook_triggers.user_id, userId),
            isNull(cloud_agent_webhook_triggers.organization_id)
          )
        );
    }
  } catch (error) {
    console.error('[webhook-trigger-cleanup] trigger cleanup request failed', {
      triggerId,
      organizationId,
      userId,
      error,
    });
    return markRetry(row, claimedAt, error instanceof Error ? error.message : String(error));
  }

  const delivered = await markInviteEmailDelivered(db, { id: row.id, claimedAt }).catch(error => {
    console.error('[webhook-trigger-cleanup] failed to mark trigger cleanup delivered', {
      triggerRowId: row.invitation_id,
      error,
    });
    return null;
  });
  if (!delivered) {
    console.error('[webhook-trigger-cleanup] trigger cleanup delivery mark skipped', {
      triggerRowId: row.invitation_id,
    });
  }
  return 'delivered';
}

async function dispatchBatch(
  rows: ExternalSideEffectOutboxRow[],
  concurrency: number,
  deadlineAt: number
): Promise<DispatchOutcome[]> {
  const outcomes = new Array<DispatchOutcome>(rows.length);
  let nextIndex = 0;
  const workers = Math.min(concurrency, rows.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (nextIndex < rows.length) {
        const index = nextIndex;
        nextIndex += 1;
        const row = rows[index];
        if (!row) continue;
        outcomes[index] = await dispatchTriggerCleanup(row, deadlineAt);
      }
    })
  );
  return outcomes;
}

/**
 * Drains due trigger-cleanup outbox rows with bounded concurrency and a wall-
 * clock deadline. Recovery scopes its immediate pass to the rows it just
 * recorded; the cron drainer leaves `invitationIds` unset to retry every due
 * row.
 */
export async function dispatchQueuedWebhookTriggerCleanups(params?: {
  limit?: number;
  deadlineMs?: number;
  concurrency?: number;
  invitationIds?: readonly string[];
}): Promise<WebhookTriggerCleanupSummary> {
  const summary: WebhookTriggerCleanupSummary = {
    reclaimed: 0,
    claimed: 0,
    delivered: 0,
    retried: 0,
    failed: 0,
  };
  if (!isWebhookAgentConfigured()) return summary;

  const [reclaimedRows, rearmedRows] = await Promise.all([
    reclaimStaleWebhookTriggerCleanups(db),
    rearmFailedWebhookTriggerCleanups(db),
  ]);
  summary.reclaimed = reclaimedRows.length + rearmedRows.length;

  const deadlineAt = Date.now() + (params?.deadlineMs ?? DEFAULT_CLEANUP_DEADLINE_MS);
  const requestedConcurrency = params?.concurrency ?? CLEANUP_CONCURRENCY;
  const concurrency = Number.isFinite(requestedConcurrency)
    ? Math.max(1, Math.floor(requestedConcurrency))
    : CLEANUP_CONCURRENCY;
  let remaining = Math.max(1, Math.floor(params?.limit ?? DEFAULT_CLEANUP_LIMIT));

  while (remaining > 0 && Date.now() < deadlineAt) {
    const claimed = await claimDueWebhookTriggerCleanups(
      db,
      Math.min(remaining, concurrency),
      params?.invitationIds
    );
    if (claimed.length === 0) break;
    summary.claimed += claimed.length;
    remaining -= claimed.length;
    const outcomes = await dispatchBatch(claimed, concurrency, deadlineAt);
    for (const outcome of outcomes) summary[outcome] += 1;
  }
  return summary;
}

/**
 * Immediate post-commit attempt: finds legacy creator-run organization rows
 * that no longer need a database-side marker, then drains the durable cleanup
 * rows recorded by the recovery. Anything left pending is retried by cron.
 */
export async function finishRecoveredWebhookTriggerCleanup(
  kiloUserId: string,
  recoveredTriggerRowIds: readonly string[],
  budgetMs = DEFAULT_CLEANUP_DEADLINE_MS
): Promise<WebhookTriggerCleanupSummary | null> {
  if (!isWebhookAgentConfigured()) return null;
  const deadlineAt = Date.now() + budgetMs;
  const legacyRowIds = await sweepLegacyCreatorOrgTriggers(kiloUserId, deadlineAt);
  const invitationIds = [...new Set([...recoveredTriggerRowIds, ...legacyRowIds])];
  if (invitationIds.length === 0) return null;
  return dispatchQueuedWebhookTriggerCleanups({
    deadlineMs: Math.max(0, deadlineAt - Date.now()),
    limit: invitationIds.length,
    invitationIds,
  });
}
