import { USAGE_DIMENSION_MAX_LENGTH } from '@kilocode/usage-contracts';
import { sql } from 'drizzle-orm';
import type { NodePgQueryResultHKT } from 'drizzle-orm/node-postgres';
import type { PgDatabase } from 'drizzle-orm/pg-core';

const LOOKUP_BATCH_SIZE = 1_000;

/** The usage rollups' cap on a lookup value, so the unique index entry fits a B-tree page. */
export const LOOKUP_VALUE_MAX_LENGTH = USAGE_DIMENSION_MAX_LENGTH;

/** Any Drizzle node-postgres database or transaction, such as the web one or `WorkerDb`. */
type Tx = Pick<PgDatabase<NodePgQueryResultHKT>, 'execute'>;

type LookupTable = 'usage_model' | 'usage_provider' | 'usage_project';

/**
 * Maps each distinct non-null value to its id in the lookup `table` (whose id
 * column is `<table>_id` and value column is `<table>`), inserting the values
 * that are missing. Existing values are read first and only the missing ones are
 * inserted, so the serial is not advanced for every hour's known values. Missing
 * values are inserted in sorted order so concurrent builds of different hours
 * lock the unique index entries in the same order.
 */
export async function resolveLookupIds(
  tx: Tx,
  table: LookupTable,
  values: Iterable<string | null>,
  beforeStatement?: () => Promise<void>
): Promise<Map<string, number>> {
  const distinct = [...new Set([...values].filter((value): value is string => value !== null))];
  const ids = new Map<string, number>();
  const tableId = sql.identifier(table);
  const idColumn = sql.identifier(`${table}_id`);
  const select = async (wanted: string[]) => {
    await beforeStatement?.();
    const result = await tx.execute<{ id: number; value: string }>(sql`
      SELECT ${idColumn} AS id, ${tableId} AS value
      FROM ${tableId}
      WHERE ${tableId} IN (SELECT jsonb_array_elements_text(${JSON.stringify(wanted)}::jsonb))
    `);
    for (const row of result.rows) ids.set(row.value, row.id);
  };

  for (let index = 0; index < distinct.length; index += LOOKUP_BATCH_SIZE) {
    await select(distinct.slice(index, index + LOOKUP_BATCH_SIZE));
  }
  const missing = distinct.filter(value => !ids.has(value)).sort();
  for (let index = 0; index < missing.length; index += LOOKUP_BATCH_SIZE) {
    const batch = missing.slice(index, index + LOOKUP_BATCH_SIZE);
    await beforeStatement?.();
    await tx.execute(sql`
      INSERT INTO ${tableId} (${tableId})
      SELECT value FROM jsonb_array_elements_text(${JSON.stringify(batch)}::jsonb) AS value
      ORDER BY value
      ON CONFLICT DO NOTHING
    `);
    // Also picks up values another build inserted in the meantime.
    await select(batch);
  }
  return ids;
}
