import 'server-only';

import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';

import { maybeIssueKiloPassBonusFromUsageThreshold } from '@kilocode/web-shared/lib/kilo-pass/usage-triggered-bonus';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { byok_api_keys, coding_plan_key_inventory } from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { CLEARED_CODING_PLAN_INVENTORY_CREDENTIAL } from '@/lib/coding-plans/inventory-credential-encryption';

const logError = sentryLogger('coding-plans', 'error');

export type CodingPlanCancellationReason =
  | 'user_canceled'
  | 'insufficient_credits'
  | 'account_deleted'
  | 'administrative_termination';

function timestampValue(now: string | SQL): SQL {
  return typeof now === 'string' ? sql`${now}` : now;
}

/**
 * The single canonical column set for a canceled coding-plan subscription.
 * Every cancellation, termination, and account-deletion flow assigns this set
 * so revoked subscriptions cannot retain live-period access or grace state.
 */
export function canceledSubscriptionSetSql(
  now: string | SQL,
  cancellationReason: CodingPlanCancellationReason
): SQL {
  return sql`
    status = 'canceled',
    canceled_at = ${timestampValue(now)},
    cancellation_reason = ${cancellationReason},
    cancel_at_period_end = false,
    installed_byok_key_id = NULL,
    past_due_started_at = NULL,
    payment_grace_expires_at = NULL,
    auto_top_up_attempted_for_due = NULL,
    updated_at = now()
  `;
}

/**
 * Deletes only still-linked coding-plan-managed BYOK keys. A key that was
 * detached or converted to user-managed is intentionally preserved.
 */
export async function deleteInstalledCodingPlanByokKeys(
  tx: DrizzleTransaction,
  keyIds: readonly (string | null | undefined)[]
): Promise<void> {
  const ids = keyIds.filter((id): id is string => Boolean(id));
  if (ids.length === 0) return;

  await tx
    .delete(byok_api_keys)
    .where(and(inArray(byok_api_keys.id, ids), eq(byok_api_keys.management_source, 'coding_plan')));
}

export type QueueCodingPlanInventoryRevocationOptions = {
  clearAssignedToUserId?: boolean;
};

/** Moves inventory credentials into the manual-revocation queue and clears stale error state. */
export async function queueCodingPlanInventoryRevocation(
  tx: DrizzleTransaction,
  inventoryIds: readonly (string | null | undefined)[],
  now: string | SQL,
  options: QueueCodingPlanInventoryRevocationOptions = {}
): Promise<void> {
  const ids = inventoryIds.filter((id): id is string => Boolean(id));
  if (ids.length === 0) return;

  await tx
    .update(coding_plan_key_inventory)
    .set({
      status: 'revocation_pending',
      ...CLEARED_CODING_PLAN_INVENTORY_CREDENTIAL,
      revocation_requested_at: timestampValue(now),
      last_revocation_error: null,
      ...(options.clearAssignedToUserId ? { assigned_to_user_id: null } : {}),
      updated_at: sql`now()`,
    })
    .where(inArray(coding_plan_key_inventory.id, ids));
}

/**
 * Locks and transitions one due scheduled cancellation. The caller owns the
 * transaction so skip-locked / fallback isolation semantics stay unchanged.
 */
export async function cancelCodingPlanAtPeriodEndInTransaction(
  tx: DrizzleTransaction,
  subscriptionId: string,
  nowIso: string,
  options: { skipLocked?: boolean } = {}
): Promise<boolean> {
  const { rows: lockedRows } = await tx.execute<{
    installed_byok_key_id: string | null;
    key_inventory_id: string | null;
  }>(sql`
    SELECT installed_byok_key_id, key_inventory_id
    FROM coding_plan_subscriptions
    WHERE id = ${subscriptionId}
      AND status = 'active'
      AND cancel_at_period_end = true
      AND current_period_end <= ${nowIso}
    ${options.skipLocked ? sql`FOR UPDATE SKIP LOCKED` : sql`FOR UPDATE`}
  `);
  const locked = lockedRows[0];
  if (!locked) return false;

  const { rows: cancelledRows } = await tx.execute<{ id: string }>(sql`
    UPDATE coding_plan_subscriptions
    SET ${canceledSubscriptionSetSql(nowIso, 'user_canceled')}
    WHERE id = ${subscriptionId}
      AND status = 'active'
      AND cancel_at_period_end = true
      AND current_period_end <= ${nowIso}
    RETURNING id
  `);
  if (cancelledRows.length === 0) return false;

  await deleteInstalledCodingPlanByokKeys(tx, [locked.installed_byok_key_id]);
  await queueCodingPlanInventoryRevocation(tx, [locked.key_inventory_id], nowIso);
  return true;
}

/**
 * Terminates every live coding-plan subscription for a user being erased and
 * anonymizes its inventory assignment inside the account-erasure transaction.
 */
export async function cancelCodingPlanSubscriptionsForAccountDeletion(
  tx: DrizzleTransaction,
  userId: string,
  nowIso: string
): Promise<void> {
  const { rows: inventoryRows } = await tx.execute<{ key_inventory_id: string }>(sql`
    SELECT DISTINCT key_inventory_id
    FROM coding_plan_subscriptions
    WHERE user_id = ${userId}
      AND status IN ('active', 'past_due')
      AND key_inventory_id IS NOT NULL
  `);
  await queueCodingPlanInventoryRevocation(
    tx,
    inventoryRows.map(row => row.key_inventory_id),
    nowIso,
    { clearAssignedToUserId: true }
  );
  await tx.execute(sql`
    UPDATE coding_plan_subscriptions
    SET ${canceledSubscriptionSetSql(nowIso, 'account_deleted')}
    WHERE user_id = ${userId}
      AND status IN ('active', 'past_due')
  `);
}

/** Best-effort post-charge Kilo Pass usage-bonus evaluation that never fails the charge. */
export async function evaluateCodingPlanUsageBonus(
  userId: string,
  nowIso: string = new Date().toISOString()
): Promise<void> {
  try {
    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: userId,
      nowIso,
    });
  } catch (error) {
    logError('Kilo Pass bonus evaluation failed after coding plan charge', {
      user_id: userId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Evaluates each charged user at most once per batch, preserving best-effort semantics. */
export async function evaluateCodingPlanUsageBonuses(
  userIds: Iterable<string>,
  nowIso: string = new Date().toISOString()
): Promise<void> {
  for (const userId of new Set(userIds)) {
    await evaluateCodingPlanUsageBonus(userId, nowIso);
  }
}
