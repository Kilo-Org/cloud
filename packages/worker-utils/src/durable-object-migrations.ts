import { sql } from 'drizzle-orm';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';

/**
 * True when the object's applied migration journal already reaches the bundled
 * journal. A missing or unreadable journal reads as not migrated; a Drizzle
 * handle without `.values` (a test mock) reads as not migrated too.
 */
export function migrationsCurrent(
  db: Pick<DrizzleSqliteDODatabase, 'values'>,
  latestJournalMillis: number
): boolean {
  if (typeof db.values !== 'function') return false;
  try {
    const rows = db.values<[number | string | null]>(
      sql`SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1`
    );
    const latest = rows[0]?.[0];
    if (latest === undefined || latest === null) return false;
    const recorded = Number(latest);
    return Number.isFinite(recorded) && recorded >= latestJournalMillis;
  } catch {
    return false;
  }
}
