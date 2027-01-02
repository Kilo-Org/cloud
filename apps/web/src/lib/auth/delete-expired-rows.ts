import 'server-only';
import { sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { db } from '@kilocode/web-shared/lib/drizzle';

/** Primary-key column names eligible for expired-row cleanup. */
export type ExpiredRowKeyColumn = 'id' | 'token_hash' | 'challenge';

/**
 * Delete expired rows from `table` in bounded batches using its `expires_at`
 * index and `FOR UPDATE SKIP LOCKED`, stopping after a partial batch and
 * capping the total number of statements.
 */
export async function deleteExpiredRowsInBatches(params: {
  table: PgTable;
  keyColumn: ExpiredRowKeyColumn;
  cutoff: string;
  batchSize: number;
  maxBatches: number;
}): Promise<number> {
  const { table, keyColumn, cutoff, batchSize, maxBatches } = params;
  const key = sql.raw(keyColumn);
  let deleted = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const result = await db.execute(sql`
      DELETE FROM ${table}
      WHERE ${key} = ANY (ARRAY(
        SELECT ${key} FROM ${table}
        WHERE expires_at < ${cutoff}::timestamptz
        ORDER BY expires_at ASC
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      ))
    `);
    const batchDeleted = result.rowCount ?? 0;
    deleted += batchDeleted;
    if (batchDeleted < batchSize) break;
  }
  return deleted;
}
