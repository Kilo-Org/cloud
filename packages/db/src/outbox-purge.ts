import { sql } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';

import type { LedgerDatabase } from './operation-ledger';

type TerminalOutboxTable = PgTable & {
  id: PgColumn;
  status: PgColumn;
  created_at: PgColumn;
  delivered_at: PgColumn;
};

export type TerminalOutboxStatus = 'delivered' | 'failed';

/**
 * Deletes up to `limit` terminal rows of one `status` older than `retentionDays`,
 * oldest first, and returns how many were deleted. Status predicates stay
 * literal so PostgreSQL prepared plans match the partial retention indexes.
 */
export async function purgeTerminalOutboxRows(
  database: LedgerDatabase,
  table: TerminalOutboxTable,
  params: { status: TerminalOutboxStatus; retentionDays: number; limit: number }
): Promise<number> {
  const timestamp = params.status === 'delivered' ? table.delivered_at : table.created_at;
  const statusPredicate =
    params.status === 'delivered'
      ? sql`${table.status} = 'delivered'`
      : sql`${table.status} = 'failed'`;
  const result = await database.delete(table).where(sql`${table.id} IN (
      SELECT ${table.id}
      FROM ${table}
      WHERE ${statusPredicate}
        AND ${timestamp} < now() - make_interval(days => ${params.retentionDays})
      ORDER BY ${timestamp} ASC
      LIMIT ${params.limit}
    )`);
  return result.rowCount ?? 0;
}
