import { sql, type SQL } from 'drizzle-orm';

export type MigrationJournalDb = {
  values<T extends unknown[] = unknown[]>(query: SQL): T[];
};

/**
 * Drizzle's durable-sqlite migrator compares the newest `created_at` it
 * recorded with each journal entry's `when`, and applies only the entries above
 * it. This reads that same row, so a wake whose object already holds every
 * entry skips the migrator's `CREATE TABLE`/`SELECT`/transaction work, while a
 * newly added journal entry always makes the next wake run it.
 *
 * A missing or unreadable journal reads as not migrated; a Drizzle handle
 * without `.values` (a test mock) reads as not migrated too.
 */
export function migrationsCurrent(db: MigrationJournalDb, latestJournalMillis: number): boolean {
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
