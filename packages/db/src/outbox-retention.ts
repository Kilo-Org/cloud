import { sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core';

type TerminalOutboxTable = PgTable & {
  id: AnyPgColumn;
  status: AnyPgColumn;
  created_at: AnyPgColumn;
  delivered_at: AnyPgColumn;
};

type TerminalOutboxPurgeDatabase<TTable extends TerminalOutboxTable> = {
  delete(table: TTable): {
    where(condition: SQL): PromiseLike<{ rowCount: number | null }>;
  };
};

/**
 * Deletes up to `limit` terminal rows of one `status` older than `retentionDays`, oldest first,
 * and returns how many were deleted. Status predicates stay literal so PostgreSQL can match each
 * table's partial retention indexes under prepared plans.
 */
export async function purgeTerminalOutboxRows<TTable extends TerminalOutboxTable>(
  database: TerminalOutboxPurgeDatabase<TTable>,
  params: {
    table: TTable;
    status: 'delivered' | 'failed';
    retentionDays: number;
    limit: number;
  }
): Promise<number> {
  const { table, status, retentionDays, limit } = params;
  const timestamp = status === 'delivered' ? table.delivered_at : table.created_at;
  const statusPredicate =
    status === 'delivered' ? sql`${table.status} = 'delivered'` : sql`${table.status} = 'failed'`;
  const deleted = await database.delete(table).where(sql`${table.id} IN (
      SELECT ${table.id}
      FROM ${table}
      WHERE ${statusPredicate}
        AND ${timestamp} < now() - make_interval(days => ${retentionDays})
      ORDER BY ${timestamp} ASC
      LIMIT ${limit}
    )`);
  return deleted.rowCount ?? 0;
}
