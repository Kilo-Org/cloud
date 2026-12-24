import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import { join } from 'node:path';
import pg from 'pg';
import { kfactoryPgConfig } from './database';

export async function migrateKFactoryDatabase(connectionString: string | undefined) {
  const config = kfactoryPgConfig(connectionString);
  if (config.host?.includes('-pooler.')) {
    throw new Error('KFactory migrations require a direct connection');
  }
  const client = new pg.Client({ ...config, query_timeout: 0, lock_timeout: 5_000 });
  try {
    await client.connect();
    await applyKFactoryMigrations(client);
  } finally {
    await client.end();
  }
}

export async function applyKFactoryMigrations(client: pg.Client) {
  const { rows } = await client.query<{ locked: boolean }>(
    "select pg_try_advisory_lock(hashtext('factory_migrations')) as locked"
  );
  if (!rows[0]?.locked) throw new Error('Another KFactory migration is running');
  try {
    await migrate(drizzle(client), {
      migrationsFolder: join(__dirname, 'migrations'),
      migrationsSchema: 'factory_migrations',
    });
  } finally {
    await client.query("select pg_advisory_unlock(hashtext('factory_migrations'))");
  }
}
