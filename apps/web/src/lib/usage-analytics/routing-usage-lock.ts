import { sql } from 'drizzle-orm';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';

/** Transaction advisory lock shared by routing rebuilds and user erasure. */
export const ROUTING_USAGE_ERASURE_LOCK = 'auto_routing_usage_hourly_erasure';

/**
 * Serializes account erasures with each other and with routing rollup writes.
 * Every erasure path takes it before any user-row lock: erasure clears other
 * users' `blocked_by` links, so two erasures that each held their own row
 * first could otherwise deadlock on each other's rows. Rebuilds take it only to
 * replace an hour, after aggregation, and never lock user rows.
 */
export async function lockAccountErasure(tx: DrizzleTransaction) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${ROUTING_USAGE_ERASURE_LOCK}))`);
}
