import { eq, sql } from 'drizzle-orm';
import { ACCOUNT_ERASURE_LOCK_KEY } from '@kilocode/db/account-erasure-lock';
import { coding_plan_subscriptions } from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';

/**
 * Serializes account erasures with each other. Every erasure path takes it
 * before any user-row lock: erasure clears other users' `blocked_by` links, so
 * two erasures that each held their own row first could otherwise deadlock on
 * each other's rows.
 */
export async function lockAccountErasure(tx: DrizzleTransaction) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${ACCOUNT_ERASURE_LOCK_KEY}))`);
}

/**
 * Locks the account's coding plan subscriptions before the user row. The
 * billing renewal sweep claims subscription rows (`FOR UPDATE SKIP LOCKED`) and
 * only then locks their users (`FOR NO KEY UPDATE`). Taking the same
 * subscription-then-user order during erasure prevents a deadlock where the
 * sweep waits on the erasure's user-row lock while the erasure waits on a
 * subscription the sweep claimed.
 */
export async function lockCodingPlanSubscriptionsForErasure(
  tx: DrizzleTransaction,
  userId: string
): Promise<{ keyInventoryId: string | null }[]> {
  return tx
    .select({
      keyInventoryId: coding_plan_subscriptions.key_inventory_id,
    })
    .from(coding_plan_subscriptions)
    .where(eq(coding_plan_subscriptions.user_id, userId))
    .orderBy(coding_plan_subscriptions.id)
    .for('update');
}
