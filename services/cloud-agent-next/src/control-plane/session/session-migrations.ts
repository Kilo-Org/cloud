import { sql } from 'drizzle-orm';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import migrations from './drizzle/migrations.js';

/**
 * Durable Object SQLite migrations may only create indexes. The table itself is
 * provisioned idempotently before Drizzle applies the index migration so current
 * and fresh instances share the same schema.
 */
export const CREATE_EVENT_TEXT_CHUNKS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS \`event_text_chunks\` (
	\`id\` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	\`event_id\` integer NOT NULL,
	\`delta\` text NOT NULL,
	\`timestamp\` integer NOT NULL,
	\`mutation_cursor\` integer DEFAULT 0 NOT NULL
);`;

export async function migrateSessionDatabase(db: DrizzleSqliteDODatabase): Promise<void> {
  db.run(sql.raw(CREATE_EVENT_TEXT_CHUNKS_TABLE_SQL));
  await migrate(db, migrations);
}
