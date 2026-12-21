import { parseArgs } from 'node:util';
import pg from 'pg';
import { z } from 'zod';
import { applyMigrations, loadLegacyMigrations, loadMigrations } from './migrator.ts';

const { values } = parseArgs({
  options: { apply: { type: 'boolean' }, 'legacy-only': { type: 'boolean' } },
});
const portSchema = z.coerce.number().int().min(1).max(65535).default(55432);
const port = portSchema.parse(process.env.UTS_PG_PORT);
const migrations = values['legacy-only']
  ? (await loadLegacyMigrations()).filter(({ name }) => !name.endsWith('_drizzle_baseline.sql'))
  : await loadMigrations();
const client = new pg.Client({
  host: '127.0.0.1',
  port,
  database: 'uts',
  user: 'uts_admin',
  password: 'uts-local-admin',
  ssl: false,
  options: '-c search_path=public -c lock_timeout=5s',
  connectionTimeoutMillis: 10_000,
});
try {
  await client.connect();
  await client.query(`SET lock_timeout = '5s'`);
  const { rows } = await client.query<{ lock_timeout: string }>('SHOW lock_timeout');
  if (rows[0]?.lock_timeout !== '5s') {
    throw new Error('The session lock_timeout is not pinned to 5s');
  }
  const run = await applyMigrations(client, migrations, pending => {
    for (const name of pending) console.log(`pending ${name}`);
    return values.apply === true;
  });
  for (const name of run.applied) console.log(`applied ${name}`);
} finally {
  await client.end();
}
