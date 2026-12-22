import { and, eq, inArray, or, sql } from 'drizzle-orm';
import {
  organization_memberships,
  webhook_trigger_deletion_outbox,
  type WebhookTriggerDeletionOutboxRow,
} from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  deleteWorkerTrigger,
  isWebhookAgentConfigured,
} from '@/lib/webhook-agent/webhook-agent-client';

export const TRIGGER_DELETION_OUTBOX_MAX_ATTEMPTS = 8;
export const TRIGGER_DELETION_OUTBOX_STALE_SENDING_WINDOW_MS = 5 * 60 * 1000;
export const TRIGGER_DELETION_OUTBOX_INITIAL_RETRY_BACKOFF_MS = 60 * 1000;
export const TRIGGER_DELETION_OUTBOX_MAX_RETRY_BACKOFF_MS = 60 * 60 * 1000;
export const INLINE_TRIGGER_DELETION_LIMIT = 5;

const DEFAULT_CLAIM_LIMIT = 100;
const DEFAULT_DISPATCH_CONCURRENCY = 5;
const DEFAULT_DISPATCH_BUDGET_MS = 45_000;

export type TriggerDeletionTarget = {
  triggerId: string;
  userId: string | null;
  organizationId: string | null;
};

export type TriggerDeletionDispatchSummary = {
  reclaimed: number;
  claimed: number;
  delivered: number;
  retried: number;
  failed: number;
};

type TriggerDeletionOutcome = 'delivered' | 'retried' | 'failed';
type TriggerDeletionRetryResult =
  | { outcome: 'retried'; row: WebhookTriggerDeletionOutboxRow }
  | { outcome: 'failed'; row: WebhookTriggerDeletionOutboxRow };

function clampPositive(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

function storedError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 500);
}

/** Records worker deletions in the same transaction that removes the trigger rows. */
export async function enqueueTriggerDeletions(
  tx: DrizzleTransaction,
  targets: TriggerDeletionTarget[]
): Promise<string[]> {
  if (targets.length === 0) return [];
  const rows = await tx
    .insert(webhook_trigger_deletion_outbox)
    .values(
      targets.map(target => ({
        user_id: target.userId,
        organization_id: target.organizationId,
        trigger_id: target.triggerId,
      }))
    )
    .returning({ id: webhook_trigger_deletion_outbox.id });
  return rows.map(row => row.id);
}

/** Pending deletions this account or its organizations may still need retried. */
export async function pendingTriggerDeletionIdsForRecovery(userId: string): Promise<string[]> {
  const memberships = await db
    .select({ organizationId: organization_memberships.organization_id })
    .from(organization_memberships)
    .where(eq(organization_memberships.kilo_user_id, userId));
  const organizationIds = memberships.map(row => row.organizationId);
  const filters = [
    eq(webhook_trigger_deletion_outbox.user_id, userId),
    ...(organizationIds.length > 0
      ? [inArray(webhook_trigger_deletion_outbox.organization_id, organizationIds)]
      : []),
  ];
  const rows = await db
    .select({ id: webhook_trigger_deletion_outbox.id })
    .from(webhook_trigger_deletion_outbox)
    .where(and(eq(webhook_trigger_deletion_outbox.status, 'pending'), or(...filters)));
  return rows.map(row => row.id);
}

export async function reclaimStaleTriggerDeletions(): Promise<WebhookTriggerDeletionOutboxRow[]> {
  const staleBefore = new Date(
    Date.now() - TRIGGER_DELETION_OUTBOX_STALE_SENDING_WINDOW_MS
  ).toISOString();
  return db
    .update(webhook_trigger_deletion_outbox)
    .set({ status: 'pending', claimed_at: null })
    .where(
      and(
        eq(webhook_trigger_deletion_outbox.status, 'sending'),
        sql`${webhook_trigger_deletion_outbox.claimed_at} <= ${staleBefore}::timestamptz`
      )
    )
    .returning();
}

export async function claimDueTriggerDeletions(input: {
  limit: number;
  ids?: string[];
  excludeIds?: string[];
  includeScheduled?: boolean;
}): Promise<WebhookTriggerDeletionOutboxRow[]> {
  if (input.ids && input.ids.length === 0) return [];
  const idFilter =
    input.ids && input.ids.length > 0
      ? sql`AND ${webhook_trigger_deletion_outbox.id} IN (${sql.join(
          input.ids.map(id => sql`${id}`),
          sql`, `
        )})`
      : sql``;
  const excludeFilter =
    input.excludeIds && input.excludeIds.length > 0
      ? sql`AND ${webhook_trigger_deletion_outbox.id} NOT IN (${sql.join(
          input.excludeIds.map(id => sql`${id}`),
          sql`, `
        )})`
      : sql``;
  const dueFilter = input.includeScheduled
    ? sql``
    : sql`AND coalesce(${webhook_trigger_deletion_outbox.next_attempt_at}, '-infinity'::timestamptz) <= now()`;
  const limit = clampPositive(input.limit, DEFAULT_CLAIM_LIMIT);
  return db
    .update(webhook_trigger_deletion_outbox)
    .set({
      status: 'sending',
      claimed_at: sql`now()`,
    })
    .where(sql`${webhook_trigger_deletion_outbox.id} IN (
      SELECT ${webhook_trigger_deletion_outbox.id}
      FROM ${webhook_trigger_deletion_outbox}
      WHERE ${webhook_trigger_deletion_outbox.status} = 'pending'
        ${dueFilter}
        ${idFilter}
        ${excludeFilter}
      ORDER BY ${webhook_trigger_deletion_outbox.created_at} ASC, ${webhook_trigger_deletion_outbox.id} ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )`)
    .returning();
}

export async function markTriggerDeletionDelivered(input: {
  id: string;
  claimedAt: string;
}): Promise<WebhookTriggerDeletionOutboxRow | null> {
  const [updated] = await db
    .update(webhook_trigger_deletion_outbox)
    .set({
      status: 'delivered',
      delivered_at: sql`now()`,
      next_attempt_at: null,
      claimed_at: null,
    })
    .where(
      and(
        eq(webhook_trigger_deletion_outbox.id, input.id),
        eq(webhook_trigger_deletion_outbox.status, 'sending'),
        eq(webhook_trigger_deletion_outbox.claimed_at, input.claimedAt)
      )
    )
    .returning();
  return updated ?? null;
}

export async function markTriggerDeletionRetry(input: {
  id: string;
  claimedAt: string;
  error: string;
}): Promise<TriggerDeletionRetryResult | null> {
  const [row] = await db
    .update(webhook_trigger_deletion_outbox)
    .set({
      attempts: sql`${webhook_trigger_deletion_outbox.attempts} + 1`,
      status: sql`case when ${webhook_trigger_deletion_outbox.attempts} + 1 >= ${TRIGGER_DELETION_OUTBOX_MAX_ATTEMPTS} then 'failed' else 'pending' end`,
      next_attempt_at: sql`case
        when ${webhook_trigger_deletion_outbox.attempts} + 1 >= ${TRIGGER_DELETION_OUTBOX_MAX_ATTEMPTS} then null
        else now() + (least(${TRIGGER_DELETION_OUTBOX_INITIAL_RETRY_BACKOFF_MS} * pow(2.0, ${webhook_trigger_deletion_outbox.attempts}::float8), ${TRIGGER_DELETION_OUTBOX_MAX_RETRY_BACKOFF_MS}) * interval '1 millisecond')
      end`,
      claimed_at: null,
      last_error: input.error,
    })
    .where(
      and(
        eq(webhook_trigger_deletion_outbox.id, input.id),
        eq(webhook_trigger_deletion_outbox.status, 'sending'),
        eq(webhook_trigger_deletion_outbox.claimed_at, input.claimedAt)
      )
    )
    .returning();

  if (!row) return null;
  return row.attempts >= TRIGGER_DELETION_OUTBOX_MAX_ATTEMPTS
    ? { outcome: 'failed', row }
    : { outcome: 'retried', row };
}

async function dispatchOneTriggerDeletion(
  row: WebhookTriggerDeletionOutboxRow
): Promise<TriggerDeletionOutcome> {
  const claimedAt = row.claimed_at;
  if (!claimedAt) {
    console.error('Trigger deletion outbox row claimed without a claim token', { id: row.id });
    return 'failed';
  }

  try {
    const result = await deleteWorkerTrigger(
      row.user_id ?? undefined,
      row.organization_id ?? undefined,
      row.trigger_id
    );
    if (!result.success) {
      const retry = await markTriggerDeletionRetry({
        id: row.id,
        claimedAt,
        error: result.error ?? 'worker trigger deletion failed',
      });
      return retry?.outcome === 'failed' ? 'failed' : 'retried';
    }
    await markTriggerDeletionDelivered({ id: row.id, claimedAt });
    return 'delivered';
  } catch (error) {
    const retry = await markTriggerDeletionRetry({
      id: row.id,
      claimedAt,
      error: storedError(error),
    });
    return retry?.outcome === 'failed' ? 'failed' : 'retried';
  }
}

async function dispatchBatch(
  rows: WebhookTriggerDeletionOutboxRow[],
  concurrency: number
): Promise<TriggerDeletionOutcome[]> {
  const outcomes = new Array<TriggerDeletionOutcome>(rows.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, rows.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < rows.length) {
        const index = nextIndex;
        nextIndex += 1;
        const row = rows[index];
        if (!row) continue;
        outcomes[index] = await dispatchOneTriggerDeletion(row);
      }
    })
  );
  return outcomes;
}

export async function dispatchWebhookTriggerDeletions(
  params: {
    limit?: number;
    concurrency?: number;
    ids?: string[];
    budgetMs?: number;
    includeScheduled?: boolean;
  } = {}
): Promise<TriggerDeletionDispatchSummary> {
  const summary: TriggerDeletionDispatchSummary = {
    reclaimed: 0,
    claimed: 0,
    delivered: 0,
    retried: 0,
    failed: 0,
  };
  if (!isWebhookAgentConfigured()) return summary;

  const reclaimed = await reclaimStaleTriggerDeletions();
  summary.reclaimed = reclaimed.length;

  const concurrency = clampPositive(params.concurrency, DEFAULT_DISPATCH_CONCURRENCY);
  let remaining = clampPositive(params.limit, DEFAULT_CLAIM_LIMIT);
  const deadline = Date.now() + clampPositive(params.budgetMs, DEFAULT_DISPATCH_BUDGET_MS);
  const attemptedIds = new Set<string>();
  while (remaining > 0 && Date.now() < deadline) {
    const claimed = await claimDueTriggerDeletions({
      limit: Math.min(remaining, concurrency),
      ids: params.ids,
      excludeIds: attemptedIds.size > 0 ? [...attemptedIds] : undefined,
      includeScheduled: params.includeScheduled,
    });
    if (claimed.length === 0) break;
    for (const row of claimed) attemptedIds.add(row.id);
    summary.claimed += claimed.length;
    remaining -= claimed.length;
    const outcomes = await dispatchBatch(claimed, concurrency);
    for (const outcome of outcomes) {
      summary[outcome] += 1;
    }
  }
  return summary;
}
