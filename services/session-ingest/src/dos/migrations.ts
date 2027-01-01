import { migrationsCurrent } from '@kilocode/worker-utils';
import { sql } from 'drizzle-orm';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';

export { migrationsCurrent };

/**
 * True when the object's SQLite storage holds `tableName`, or when the Drizzle
 * handle cannot query the schema (a test mock). A brand-new object holds no
 * user tables.
 */
export function hasStoredTable(
  db: Pick<DrizzleSqliteDODatabase, 'all'>,
  tableName: string
): boolean {
  if (typeof db.all !== 'function') return true;
  const rows = db.all<{ name: string }>(
    sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${tableName}`
  );
  return rows.length > 0;
}
