import { sql } from 'drizzle-orm';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';

// Keep the key unchanged so instances on different versions share the lock during a deploy.
const ACCOUNT_ERASURE_LOCK = 'auto_routing_usage_hourly_erasure';

/**
 * Serializes account erasures with each other. Every erasure path takes it
 * before any user-row lock: erasure clears other users' `blocked_by` links, so
 * two erasures that each held their own row first could otherwise deadlock on
 * each other's rows.
 */
export async function lockAccountErasure(tx: DrizzleTransaction) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${ACCOUNT_ERASURE_LOCK}))`);
}
