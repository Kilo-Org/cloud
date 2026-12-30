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

/** Session ids come from a header capped at `GATEWAY_HEADER_VALUE_MAX_LENGTH`. */
export const USAGE_SESSION_MAX_LENGTH = 500;

/**
 * The `usage_session` id of a session, inserting the session when it is new. A concurrent insert
 * of the same session returns the winning row from the conflict update. The caller caps the value
 * at `USAGE_SESSION_MAX_LENGTH`.
 */
export async function resolveUsageSessionId(tx: Tx, sessionId: string): Promise<number> {
  const existing = (
    await tx.execute<{ id: string | number }>(sql`
      SELECT session_numeric_id AS id FROM usage_session WHERE session_id = ${sessionId}
    `)
  ).rows[0]?.id;
  if (existing !== undefined) return Number(existing);
  const inserted = (
    await tx.execute<{ id: string | number }>(sql`
      INSERT INTO usage_session (session_id) VALUES (${sessionId})
      ON CONFLICT (session_id) DO UPDATE SET session_id = excluded.session_id
      RETURNING session_numeric_id AS id
    `)
  ).rows[0]?.id;
  if (inserted === undefined) throw new Error('usage_session lookup resolution failed');
  return Number(inserted);
}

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

  for (let index = 0; index < distinct.length; index += LOOKUP_BATCH_SIZE) {
    const batch = distinct.slice(index, index + LOOKUP_BATCH_SIZE);
    await beforeStatement?.();
    const result = await tx.execute<{ id: number; value: string }>(sql`
      SELECT ${idColumn} AS id, ${tableId} AS value
      FROM ${tableId}
      WHERE ${tableId} IN (SELECT jsonb_array_elements_text(${JSON.stringify(batch)}::jsonb))
    `);
    for (const row of result.rows) ids.set(row.value, row.id);
  }
  const missing = distinct.filter(value => !ids.has(value)).sort();
  for (let index = 0; index < missing.length; index += LOOKUP_BATCH_SIZE) {
    const batch = missing.slice(index, index + LOOKUP_BATCH_SIZE);
    await beforeStatement?.();
    const result = await tx.execute<{ id: number; value: string }>(sql`
      INSERT INTO ${tableId} (${tableId})
      SELECT value FROM jsonb_array_elements_text(${JSON.stringify(batch)}::jsonb) AS value
      ORDER BY value
      ON CONFLICT (${tableId}) DO UPDATE SET ${tableId} = excluded.${tableId}
      RETURNING ${idColumn} AS id, ${tableId} AS value
    `);
    for (const row of result.rows) ids.set(row.value, row.id);
  }
  return ids;
}
