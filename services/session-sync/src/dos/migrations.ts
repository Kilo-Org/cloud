import { sql } from 'drizzle-orm';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';

/**
 * Drizzle's durable-sqlite migrator compares the newest `created_at` it
 * recorded with each journal entry's `when`, and applies only the entries above
 * it. This reads that same row, so a wake whose object already holds every
 * entry skips the migrator's `CREATE TABLE`/`SELECT`/transaction work, while a
 * newly added journal entry always makes the next wake run it.
 */
export function migrationsCurrent(
  db: Pick<DrizzleSqliteDODatabase, 'values'>,
  latestJournalMillis: number
): boolean {
  try {
    const rows = db.values<[number]>(
      sql`SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1`
    );
    return (rows[0]?.[0] ?? -1) >= latestJournalMillis;
  } catch {
    // No migration table yet: this object has never run the migrator.
    return false;
  }
}
