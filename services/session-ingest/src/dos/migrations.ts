import { sql } from 'drizzle-orm';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';

const SESSION_ACCESS_CACHE_TABLES_SQL = [
  sql`CREATE TABLE IF NOT EXISTS scope_identity_fences (
    session_id text PRIMARY KEY NOT NULL,
    identity text NOT NULL,
    expires_at integer NOT NULL
  )`,
  sql`CREATE TABLE IF NOT EXISTS scoped_child_access (
    session_id text PRIMARY KEY NOT NULL,
    organization_id text,
    cloud_agent_session_scope_id text NOT NULL,
    cloud_agent_worktree_id text NOT NULL,
    member_root_kilo_session_id text NOT NULL,
    expires_at integer NOT NULL
  )`,
];

/**
 * Creates the session access cache tables before Drizzle's index migration runs.
 * Index creation stays in the migration file; tables are idempotent so an object
 * already at the latest migration skips this work.
 */
export function ensureSessionAccessCacheTables(db: Pick<DrizzleSqliteDODatabase, 'all'>): void {
  for (const statement of SESSION_ACCESS_CACHE_TABLES_SQL) {
    db.all(statement);
  }
}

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
