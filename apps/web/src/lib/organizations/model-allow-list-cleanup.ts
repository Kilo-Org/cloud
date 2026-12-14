import { organizations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { sql } from 'drizzle-orm';
import { MODEL_ALLOW_LIST_RECONCILE_BATCH_SIZE } from '@/lib/organizations/model-allow-list';

const CLEANUP_TIMEOUT_MS = 10_000;

/**
 * #14694 cleared legacy arrays. Strip only the obsolete marker, one batch per sync across all
 * plans. Busy rows wait for the next cycle. Remove this step when the backlog is gone.
 */
export async function cleanupModelAllowListSettings(
  deadline: number
): Promise<number | 'budget_exhausted'> {
  if (Date.now() + CLEANUP_TIMEOUT_MS > deadline) return 'budget_exhausted';
  return db.transaction(async tx => {
    await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
    await tx.execute(
      sql`SELECT set_config('statement_timeout', ${String(CLEANUP_TIMEOUT_MS)}, true)`
    );
    const result = await tx.execute(sql`
      WITH targets AS (
        SELECT ${organizations.id} AS id FROM ${organizations}
        WHERE ${organizations.settings} ? 'model_allow_list_version'
        ORDER BY ${organizations.id}
        LIMIT ${MODEL_ALLOW_LIST_RECONCILE_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE ${organizations}
      SET settings = ${organizations.settings} - 'model_allow_list_version'
      FROM targets
      WHERE ${organizations.id} = targets.id
    `);
    return result.rowCount ?? 0;
  });
}
