import { sql, type SQL } from 'drizzle-orm';
import { kilocode_users } from '@kilocode/db';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { BACKFILL_BATCH_SIZE } from '@/lib/backfills/batch';

const POPULATION = 20_000;

/**
 * The plan of a backfill's candidate select against an analyzed table of fully backfilled users,
 * some of them blocked or soft-deleted. The population is inserted and analyzed in a transaction
 * that rolls back, so no other test sees it.
 */
export async function explainUserBackfillCandidates(candidates: SQL | undefined): Promise<string> {
  const rollback = new Error('rollback the planner population');
  let plan = '';
  try {
    await db.transaction(async tx => {
      await tx.execute(sql`
        INSERT INTO ${kilocode_users} (
          id, google_user_email, google_user_name, google_user_image_url, stripe_customer_id,
          normalized_email, email_domain, blocked_reason, blocked_at,
          openrouter_upstream_safety_identifier, openrouter_downstream_safety_identifier,
          vercel_downstream_safety_identifier
        )
        SELECT 'plan-user-' || n,
               'plan-user-' || n || '@example.com',
               'Plan User',
               'https://example.com/avatar.png',
               'plan-customer-' || n,
               'plan-user-' || n || '@example.com',
               'example.com',
               CASE WHEN n % 100 = 0 THEN 'soft-deleted at 2026-01-01T00:00:00.000Z'
                    WHEN n % 12 = 0 THEN 'abuse' END,
               CASE WHEN n % 100 <> 0 AND n % 12 = 0 THEN now() END,
               'plan-upstream-' || n,
               'plan-downstream-' || n,
               'plan-vercel-' || n
        FROM generate_series(1, ${POPULATION}) AS n
      `);
      await tx.execute(sql`ANALYZE ${kilocode_users}`);
      const candidateSelect = tx
        .select({ id: kilocode_users.id })
        .from(kilocode_users)
        .where(candidates)
        .limit(BACKFILL_BATCH_SIZE);
      const result = await tx.execute(sql`EXPLAIN ${candidateSelect}`);
      plan = result.rows.map(row => Object.values(row).join(' ')).join('\n');
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
  return plan;
}
