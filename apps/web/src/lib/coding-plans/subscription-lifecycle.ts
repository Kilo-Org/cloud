import 'server-only';

import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';

import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { maybeIssueKiloPassBonusFromUsageThreshold } from '@kilocode/web-shared/lib/kilo-pass/usage-triggered-bonus';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { byok_api_keys, coding_plan_key_inventory } from '@kilocode/db/schema';

import { CLEARED_CODING_PLAN_INVENTORY_CREDENTIAL } from '@/lib/coding-plans/inventory-credential-encryption';

const logError = sentryLogger('coding-plan-subscription-lifecycle', 'error');

export type CodingPlanCancellationReason =
  | 'user_canceled'
  | 'insufficient_credits'
  | 'account_deleted'
  | 'administrative_termination';

/** The canonical field set written by every subscription termination transition. */
export function codingPlanTerminationValues(
  reason: CodingPlanCancellationReason,
  canceledAt: string | SQL = sql`now()`
) {
  return {
    status: 'canceled' as const,
    canceled_at: canceledAt,
    cancellation_reason: reason,
    cancel_at_period_end: false,
    installed_byok_key_id: null,
    past_due_started_at: null,
    payment_grace_expires_at: null,
    auto_top_up_attempted_for_due: null,
    updated_at: sql`now()`,
  };
}

type CredentialRevocationInput = {
  installedByokKeyIds?: readonly string[];
  inventoryIds?: readonly string[];
  revokedAt?: string | SQL;
  /** Account deletion detaches the erased user from the queued inventory row. */
  clearAssignedToUserId?: boolean;
};

/**
 * The canonical credential-revocation side effects for a terminated subscription:
 * delete only coding-plan-managed BYOK rows and queue the inventory credential for
 * upstream revocation, clearing any stale revocation error.
 */
export async function revokeCodingPlanCredentials(
  tx: DrizzleTransaction,
  input: CredentialRevocationInput
): Promise<void> {
  const {
    installedByokKeyIds = [],
    inventoryIds = [],
    revokedAt = sql`now()`,
    clearAssignedToUserId = false,
  } = input;

  const byokIds = [...new Set(installedByokKeyIds)];
  if (byokIds.length > 0) {
    await tx
      .delete(byok_api_keys)
      .where(
        and(inArray(byok_api_keys.id, byokIds), eq(byok_api_keys.management_source, 'coding_plan'))
      );
  }

  const inventoryIdsToQueue = [...new Set(inventoryIds)];
  if (inventoryIdsToQueue.length > 0) {
    await tx
      .update(coding_plan_key_inventory)
      .set({
        status: 'revocation_pending',
        ...CLEARED_CODING_PLAN_INVENTORY_CREDENTIAL,
        revocation_requested_at: revokedAt,
        last_revocation_error: null,
        updated_at: sql`now()`,
        ...(clearAssignedToUserId ? { assigned_to_user_id: null } : {}),
      })
      .where(inArray(coding_plan_key_inventory.id, inventoryIdsToQueue));
  }
}

/** Best-effort post-commit Kilo Pass usage-bonus evaluation shared by activation and renewal. */
export async function evaluateCodingPlanUsageBonus(
  userId: string,
  nowIso = new Date().toISOString()
): Promise<void> {
  try {
    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: userId,
      nowIso,
    });
  } catch (error) {
    logError('Kilo Pass bonus evaluation failed after coding plan transition', {
      user_id: userId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
