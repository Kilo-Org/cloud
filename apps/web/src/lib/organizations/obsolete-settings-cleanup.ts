import { sql, type SQL } from 'drizzle-orm';
import { organizations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getPostgresErrorCode } from '@/lib/db-errors';

/**
 * Organization settings keys that nothing reads and `OrganizationSettingsSchema` no longer declares:
 * the provider deny list that `provider_allow_list` replaced in #2826 and its migration marker,
 * removed in #2861. The provider sync strips them from every organization, a batch per cycle, so
 * this can be deleted once no organization carries them.
 */
const OBSOLETE_SETTINGS_KEYS = ['provider_deny_list', 'provider_policy_mode'] as const;

const BATCH_SIZE = 1_000;
const LOCK_NOT_AVAILABLE = '55P03';

/**
 * Removes `OBSOLETE_SETTINGS_KEYS` from up to `batchSize` organizations and returns how many it
 * updated. The rows are locked in id order, like the other batched organization writers, so it
 * cannot deadlock with them, and a busy row leaves the batch to the next cycle.
 */
export async function stripObsoleteOrganizationSettings(
  batchSize: number = BATCH_SIZE
): Promise<number> {
  const keys = sql`array[${sql.join(
    OBSOLETE_SETTINGS_KEYS.map(key => sql`${key}`),
    sql`, `
  )}]::text[]`;
  try {
    return await stripBatch(keys, batchSize);
  } catch (err) {
    if (getPostgresErrorCode(err) === LOCK_NOT_AVAILABLE) return 0;
    throw err;
  }
}

async function stripBatch(keys: SQL, batchSize: number): Promise<number> {
  return db.transaction(async tx => {
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = '5s'`));
    await tx.execute(sql.raw(`SET LOCAL statement_timeout = '30s'`));
    const { rows } = await tx.execute<{ id: string }>(sql`
      WITH targets AS (
        SELECT ${organizations.id} AS id
        FROM ${organizations}
        WHERE ${organizations.settings} ?| ${keys}
        ORDER BY ${organizations.id}
        LIMIT ${batchSize}
        FOR UPDATE
      )
      UPDATE ${organizations}
      SET settings = ${organizations.settings} - ${keys}
      FROM targets
      WHERE ${organizations.id} = targets.id
      RETURNING ${organizations.id} AS id
    `);
    return rows.length;
  });
}
