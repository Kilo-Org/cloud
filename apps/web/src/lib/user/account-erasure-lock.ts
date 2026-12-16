import { sql } from 'drizzle-orm';
import { ACCOUNT_ERASURE_LOCK_KEY } from '@kilocode/db/account-erasure-lock';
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
